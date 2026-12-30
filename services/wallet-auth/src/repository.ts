import { randomUUID } from "node:crypto";

import type { Pool, QueryResultRow } from "pg";

import { ACCOUNT_FAILURE_LIMIT } from "../../../packages/service-kit/src/login.js";
import type { Persona } from "./guests.js";
import { approvalError, type ApprovalResult } from "./policy.js";

export { ACCOUNT_FAILURE_LIMIT };

export interface Account {
  id: string;
  profileId: string;
  passwordHash: string;
  failedAttempts: number;
  lockedUntil: Date | null;
  // The made-up identity a credential offer is for.
  persona: string | null;
  // Set for a practice account only.
  expiresAt: Date | null;
}
export interface GuestAccount {
  profileId: string;
  passwordHash: string;
  persona: Persona;
}
export interface Session {
  tokenHash: string;
  accountId: string;
  expiresAt: Date;
  reauthenticatedAt: Date | null;
  revokedAt: Date | null;
}
export interface ApprovalRequest {
  id: string;
  subjectAccountId: string;
  requestRef: string;
  expiresAt: Date;
  decidedAt: Date | null;
}
export interface ApprovalEvent {
  id: string;
  requestId: string;
  accountId: string;
  approvedAt: Date;
}
export interface Repository {
  migrate(): Promise<void>;
  createAccount(
    profileId: string,
    passwordHash: string,
  ): Promise<Account | undefined>;
  findAccount(profileId: string): Promise<Account | undefined>;
  findAccountById(id: string): Promise<Account | undefined>;
  // All or nothing; undefined when `limit` copies are already live.
  createGuests(
    guests: GuestAccount[],
    expiresAt: Date,
    now: Date,
    limit: number,
  ): Promise<Account[] | undefined>;
  expireAccounts(ids: string[], now: Date): Promise<void>;
  sourceAllowed(
    accountId: string,
    sourceHash: string,
    now: Date,
  ): Promise<boolean>;
  recordFailure(
    accountId: string,
    sourceHash: string,
    now: Date,
  ): Promise<void>;
  recordPairFailure(
    accountId: string,
    sourceHash: string,
    now: Date,
  ): Promise<void>;
  clearSource(accountId: string, sourceHash: string): Promise<void>;
  createSession(
    accountId: string,
    tokenHash: string,
    now: Date,
  ): Promise<Session | undefined>;
  findSession(tokenHash: string): Promise<Session | undefined>;
  reauthenticate(tokenHash: string, now: Date): Promise<boolean>;
  revokeSession(tokenHash: string, now: Date): Promise<void>;
  createRequest(
    subjectAccountId: string,
    requestRef: string,
    expiresAt: Date,
  ): Promise<ApprovalRequest>;
  approve(
    tokenHash: string,
    requestId: string,
    now: Date,
  ): Promise<ApprovalResult>;
}

const accountColumns = `id, profile_id AS "profileId", password_hash AS "passwordHash", failed_attempts AS "failedAttempts", locked_until AS "lockedUntil", persona, expires_at AS "expiresAt"`;
const sessionColumns = `token_hash AS "tokenHash", account_id AS "accountId", expires_at AS "expiresAt", reauthenticated_at AS "reauthenticatedAt", revoked_at AS "revokedAt"`;
const requestColumns = `id, subject_account_id AS "subjectAccountId", request_ref AS "requestRef", expires_at AS "expiresAt", decided_at AS "decidedAt"`;
const sourceFailureUpsert = `INSERT INTO wallet_login_failures
  (account_id, source_hash, failures, next_allowed_at) VALUES ($1, $2, 1, NULL)
  ON CONFLICT (account_id, source_hash) DO UPDATE SET
    failures = wallet_login_failures.failures + 1,
    next_allowed_at = CASE WHEN wallet_login_failures.failures + 1 >= 3 THEN
      $3::timestamptz + LEAST(
        power(2, LEAST(wallet_login_failures.failures - 2, 10)), 900
      ) * interval '1 second' ELSE NULL END
  RETURNING account_id`;

export function createPgRepository(pool: Pool): Repository {
  async function query<T extends QueryResultRow>(
    sql: string,
    values: unknown[] = [],
  ) {
    try {
      return await pool.query<T>(sql, values);
    } catch {
      throw new Error("Wallet storage operation failed");
    }
  }
  return {
    async migrate() {
      await query(`CREATE TABLE IF NOT EXISTS wallet_accounts (
        id uuid PRIMARY KEY, profile_id text UNIQUE NOT NULL,
        password_hash text NOT NULL, failed_attempts integer NOT NULL DEFAULT 0,
        locked_until timestamptz
      );
      CREATE TABLE IF NOT EXISTS wallet_login_failures (
        account_id uuid NOT NULL REFERENCES wallet_accounts(id),
        source_hash text NOT NULL, failures integer NOT NULL,
        next_allowed_at timestamptz, PRIMARY KEY (account_id, source_hash)
      );
      CREATE TABLE IF NOT EXISTS wallet_sessions (
        token_hash text PRIMARY KEY, account_id uuid NOT NULL REFERENCES wallet_accounts(id),
        expires_at timestamptz NOT NULL, reauthenticated_at timestamptz, revoked_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS wallet_approval_requests (
        id uuid PRIMARY KEY, subject_account_id uuid NOT NULL REFERENCES wallet_accounts(id),
        request_ref text NOT NULL, expires_at timestamptz NOT NULL, decided_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS wallet_approval_events (
        id uuid PRIMARY KEY, request_id uuid UNIQUE NOT NULL REFERENCES wallet_approval_requests(id),
        account_id uuid NOT NULL REFERENCES wallet_accounts(id), approved_at timestamptz NOT NULL
      );
      ALTER TABLE wallet_accounts ADD COLUMN IF NOT EXISTS persona text;
      ALTER TABLE wallet_accounts ADD COLUMN IF NOT EXISTS expires_at timestamptz;
      UPDATE wallet_accounts SET persona = profile_id
        WHERE persona IS NULL AND profile_id IN ('meera', 'tara')`);
    },
    async createAccount(profileId, passwordHash) {
      return (
        await query<Account>(
          `INSERT INTO wallet_accounts (id, profile_id, password_hash, persona) VALUES ($1, $2, $3, CASE WHEN $2::text IN ('meera', 'tara') THEN $2::text END) ON CONFLICT (profile_id) DO NOTHING RETURNING ${accountColumns}`,
          [randomUUID(), profileId, passwordHash],
        )
      ).rows[0];
    },
    async createGuests(guests, expiresAt, now, limit) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext('wallet_guests'))",
        );
        const live = (
          await client.query<{ count: string }>(
            "SELECT count(*) AS count FROM wallet_accounts WHERE expires_at > $1",
            [now],
          )
        ).rows[0]!.count;
        if (Number(live) >= limit * guests.length) {
          await client.query("ROLLBACK");
          return undefined;
        }
        const accounts: Account[] = [];
        for (const guest of guests)
          accounts.push(
            (
              await client.query<Account>(
                `INSERT INTO wallet_accounts (id, profile_id, password_hash, persona, expires_at) VALUES ($1, $2, $3, $4, $5) RETURNING ${accountColumns}`,
                [
                  randomUUID(),
                  guest.profileId,
                  guest.passwordHash,
                  guest.persona,
                  expiresAt,
                ],
              )
            ).rows[0]!,
          );
        await client.query("COMMIT");
        return accounts;
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Wallet storage operation failed");
      } finally {
        client.release();
      }
    },
    async expireAccounts(ids, now) {
      await query(
        "UPDATE wallet_accounts SET expires_at = $2 WHERE id = ANY($1) AND expires_at IS NOT NULL",
        [ids, now],
      );
    },
    async findAccount(profileId) {
      return (
        await query<Account>(
          `SELECT ${accountColumns} FROM wallet_accounts WHERE profile_id = $1`,
          [profileId],
        )
      ).rows[0];
    },
    async findAccountById(id) {
      return (
        await query<Account>(
          `SELECT ${accountColumns} FROM wallet_accounts WHERE id = $1`,
          [id],
        )
      ).rows[0];
    },
    async sourceAllowed(accountId, sourceHash, now) {
      return (
        await query<{ allowed: boolean }>(
          `SELECT NOT EXISTS (
            SELECT 1 FROM wallet_login_failures
            WHERE account_id = $1 AND source_hash = $2 AND next_allowed_at > $3
          ) AS allowed`,
          [accountId, sourceHash, now],
        )
      ).rows[0]!.allowed;
    },
    async recordFailure(accountId, sourceHash, now) {
      await query(
        `WITH pair_failure AS (${sourceFailureUpsert})
        UPDATE wallet_accounts SET
        failed_attempts = CASE WHEN locked_until <= $3 THEN 1 ELSE failed_attempts + 1 END,
        locked_until = CASE WHEN locked_until <= $3 THEN NULL
          WHEN failed_attempts + 1 >= $4 THEN $3::timestamptz + interval '15 minutes' ELSE NULL END
        WHERE id IN (SELECT account_id FROM pair_failure)
          AND (locked_until IS NULL OR locked_until <= $3)`,
        [accountId, sourceHash, now, ACCOUNT_FAILURE_LIMIT],
      );
    },
    async recordPairFailure(accountId, sourceHash, now) {
      await query(sourceFailureUpsert, [accountId, sourceHash, now]);
    },
    async clearSource(accountId, sourceHash) {
      await query(
        "DELETE FROM wallet_login_failures WHERE account_id = $1 AND source_hash = $2",
        [accountId, sourceHash],
      );
    },
    async createSession(accountId, tokenHash, now) {
      return (
        await query<Session>(
          `WITH eligible AS (
        UPDATE wallet_accounts SET failed_attempts = 0, locked_until = NULL
        WHERE id = $1 AND (locked_until IS NULL OR locked_until <= $3) RETURNING id
      ) INSERT INTO wallet_sessions (token_hash, account_id, expires_at)
        SELECT $2, id, $3::timestamptz + interval '30 minutes' FROM eligible RETURNING ${sessionColumns}`,
          [accountId, tokenHash, now],
        )
      ).rows[0];
    },
    async findSession(tokenHash) {
      return (
        await query<Session>(
          `SELECT ${sessionColumns} FROM wallet_sessions WHERE token_hash = $1`,
          [tokenHash],
        )
      ).rows[0];
    },
    async reauthenticate(tokenHash, now) {
      return (
        (
          await query(
            `UPDATE wallet_sessions s SET reauthenticated_at = $2 WHERE token_hash = $1
        AND revoked_at IS NULL AND expires_at > $2 AND EXISTS (
          SELECT 1 FROM wallet_accounts a WHERE a.id = s.account_id AND (a.locked_until IS NULL OR a.locked_until <= $2)
        ) RETURNING token_hash`,
            [tokenHash, now],
          )
        ).rowCount === 1
      );
    },
    async revokeSession(tokenHash, now) {
      await query(
        "UPDATE wallet_sessions SET revoked_at = $2 WHERE token_hash = $1",
        [tokenHash, now],
      );
    },
    async createRequest(subjectAccountId, requestRef, expiresAt) {
      return (
        await query<ApprovalRequest>(
          `INSERT INTO wallet_approval_requests (id, subject_account_id, request_ref, expires_at)
        VALUES ($1, $2, $3, $4) RETURNING ${requestColumns}`,
          [randomUUID(), subjectAccountId, requestRef, expiresAt],
        )
      ).rows[0]!;
    },
    async approve(tokenHash, requestId, now) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const session = (
          await client.query<Session>(
            `SELECT ${sessionColumns} FROM wallet_sessions WHERE token_hash = $1 FOR UPDATE`,
            [tokenHash],
          )
        ).rows[0];
        const request = (
          await client.query<ApprovalRequest>(
            `SELECT ${requestColumns} FROM wallet_approval_requests WHERE id = $1 FOR UPDATE`,
            [requestId],
          )
        ).rows[0];
        const error = approvalError(session, request, now);
        if (error) {
          await client.query("ROLLBACK");
          return { ok: false, error };
        }
        const approvalEventId = randomUUID();
        await client.query(
          "INSERT INTO wallet_approval_events (id, request_id, account_id, approved_at) VALUES ($1, $2, $3, $4)",
          [approvalEventId, requestId, session!.accountId, now],
        );
        await client.query(
          "UPDATE wallet_approval_requests SET decided_at = $2 WHERE id = $1",
          [requestId, now],
        );
        await client.query("COMMIT");
        return { ok: true, approvalEventId };
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Wallet approval failed");
      } finally {
        client.release();
      }
    },
  };
}
