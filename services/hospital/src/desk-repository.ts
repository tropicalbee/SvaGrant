import { randomUUID } from "node:crypto";

import type { Pool, QueryResultRow } from "pg";

import {
  ACCOUNT_FAILURE_LIMIT,
  type LoginAccount,
  type LoginStore,
} from "../../../packages/service-kit/src/login.js";

export interface StaffAccount extends LoginAccount {
  name: string;
}
export interface StaffSession {
  tokenHash: string;
  name: string;
  // The only calendar this desk can see.
  calendarRef: string;
  createdAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
}
// What the desk can know about one visit, real or made up.
export interface VisitFacts {
  visitId: string;
  department: string;
  slot: string;
  reason: string | null;
  ticket: string | null;
  ticketExpiresAt: Date | null;
  // The ticket was answered.
  decided: boolean;
  booked: boolean;
  refused: boolean;
  // The person cancelled the booking. Samples have none.
  cancelled?: boolean;
  checkedWith: "DIGITAL_ID" | "STAFF" | null;
  name: string | null;
  dateOfBirth: string | null;
}
export interface DeskRepository extends LoginStore {
  createStaff(name: string, passwordHash: string): Promise<boolean>;
  findStaff(name: string): Promise<StaffAccount | undefined>;
  clearSource(id: string, sourceHash: string): Promise<void>;
  saveStaffSession(session: StaffSession): Promise<void>;
  findStaffSession(tokenHash: string): Promise<StaffSession | undefined>;
  touchStaffSession(tokenHash: string, now: Date): Promise<void>;
  revokeStaffSession(tokenHash: string, now: Date): Promise<void>;
  // Adds the made-up visits only when the calendar holds nothing at all.
  seedSamples(calendarRef: string, samples: VisitFacts[]): Promise<void>;
  samples(calendarRef: string): Promise<VisitFacts[]>;
  // Changes a sample that is still waiting; false otherwise.
  decideSample(visitId: string, verified: boolean): Promise<boolean>;
}

const staffColumns = `id, name, password_hash AS "passwordHash", locked_until AS "lockedUntil"`;
const sessionColumns = `token_hash AS "tokenHash", name, calendar_ref AS "calendarRef", created_at AS "createdAt", last_seen_at AS "lastSeenAt", revoked_at AS "revokedAt"`;
const sampleColumns = `visit_id AS "visitId", department, slot, reason, ticket, ticket_expires_at AS "ticketExpiresAt", decided, booked, refused, checked_with AS "checkedWith", name, date_of_birth AS "dateOfBirth"`;
const failureUpsert = `INSERT INTO hospital_staff_failures
  (staff_id, source_hash, failures, next_allowed_at) VALUES ($1, $2, 1, NULL)
  ON CONFLICT (staff_id, source_hash) DO UPDATE SET
    failures = hospital_staff_failures.failures + 1,
    next_allowed_at = CASE WHEN hospital_staff_failures.failures + 1 >= 3 THEN
      $3::timestamptz + LEAST(
        power(2, LEAST(hospital_staff_failures.failures - 2, 10)), 900
      ) * interval '1 second' ELSE NULL END
  RETURNING staff_id`;

export const deskSchema = `CREATE TABLE IF NOT EXISTS hospital_staff (
        id uuid PRIMARY KEY, name text UNIQUE NOT NULL, password_hash text NOT NULL,
        failed_attempts integer NOT NULL DEFAULT 0, locked_until timestamptz
      );
      CREATE TABLE IF NOT EXISTS hospital_staff_failures (
        staff_id uuid NOT NULL REFERENCES hospital_staff(id),
        source_hash text NOT NULL, failures integer NOT NULL,
        next_allowed_at timestamptz, PRIMARY KEY (staff_id, source_hash)
      );
      CREATE TABLE IF NOT EXISTS hospital_staff_sessions (
        token_hash varchar(64) PRIMARY KEY, name text NOT NULL, calendar_ref uuid NOT NULL,
        created_at timestamptz NOT NULL, last_seen_at timestamptz NOT NULL,
        revoked_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS hospital_sample_visits (
        visit_id uuid PRIMARY KEY, calendar_ref uuid NOT NULL,
        department text NOT NULL, slot text NOT NULL, reason text,
        ticket text, ticket_expires_at timestamptz,
        decided boolean NOT NULL, booked boolean NOT NULL, refused boolean NOT NULL,
        checked_with text, name text, date_of_birth text
      )`;

export function createPgDeskRepository(pool: Pool): DeskRepository {
  async function query<T extends QueryResultRow>(
    sql: string,
    values: unknown[] = [],
  ) {
    try {
      return await pool.query<T>(sql, values);
    } catch {
      throw new Error("Hospital storage operation failed");
    }
  }
  return {
    async createStaff(name, passwordHash) {
      const result = await query(
        "INSERT INTO hospital_staff (id, name, password_hash) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING",
        [randomUUID(), name, passwordHash],
      );
      return result.rowCount === 1;
    },
    async findStaff(name) {
      return (
        await query<StaffAccount>(
          `SELECT ${staffColumns} FROM hospital_staff WHERE name = $1`,
          [name],
        )
      ).rows[0];
    },
    async sourceAllowed(id, sourceHash, now) {
      return (
        await query<{ allowed: boolean }>(
          `SELECT NOT EXISTS (
            SELECT 1 FROM hospital_staff_failures
            WHERE staff_id = $1 AND source_hash = $2 AND next_allowed_at > $3
          ) AS allowed`,
          [id, sourceHash, now],
        )
      ).rows[0]!.allowed;
    },
    async recordFailure(id, sourceHash, now) {
      await query(
        `WITH pair_failure AS (${failureUpsert})
        UPDATE hospital_staff SET
        failed_attempts = CASE WHEN locked_until <= $3 THEN 1 ELSE failed_attempts + 1 END,
        locked_until = CASE WHEN locked_until <= $3 THEN NULL
          WHEN failed_attempts + 1 >= $4 THEN $3::timestamptz + interval '15 minutes' ELSE NULL END
        WHERE id IN (SELECT staff_id FROM pair_failure)
          AND (locked_until IS NULL OR locked_until <= $3)`,
        [id, sourceHash, now, ACCOUNT_FAILURE_LIMIT],
      );
    },
    async recordPairFailure(id, sourceHash, now) {
      await query(failureUpsert, [id, sourceHash, now]);
    },
    async clearSource(id, sourceHash) {
      await query(
        "DELETE FROM hospital_staff_failures WHERE staff_id = $1 AND source_hash = $2",
        [id, sourceHash],
      );
      await query(
        "UPDATE hospital_staff SET failed_attempts = 0, locked_until = NULL WHERE id = $1",
        [id],
      );
    },
    async saveStaffSession(session) {
      await query(
        `INSERT INTO hospital_staff_sessions (token_hash, name, calendar_ref, created_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          session.tokenHash,
          session.name,
          session.calendarRef,
          session.createdAt,
          session.lastSeenAt,
        ],
      );
    },
    async findStaffSession(tokenHash) {
      return (
        await query<StaffSession>(
          `SELECT ${sessionColumns} FROM hospital_staff_sessions WHERE token_hash = $1`,
          [tokenHash],
        )
      ).rows[0];
    },
    async touchStaffSession(tokenHash, now) {
      await query(
        "UPDATE hospital_staff_sessions SET last_seen_at = $2 WHERE token_hash = $1",
        [tokenHash, now],
      );
    },
    async revokeStaffSession(tokenHash, now) {
      await query(
        "UPDATE hospital_staff_sessions SET revoked_at = $2 WHERE token_hash = $1",
        [tokenHash, now],
      );
    },
    async seedSamples(calendarRef, samples) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "hospital-samples:" + calendarRef,
        ]);
        const used = await client.query(
          `SELECT 1 FROM hospital_sample_visits WHERE calendar_ref = $1
           UNION ALL SELECT 1 FROM hospital_intents WHERE calendar_ref = $1 LIMIT 1`,
          [calendarRef],
        );
        if (!used.rowCount)
          for (const sample of samples)
            await client.query(
              `INSERT INTO hospital_sample_visits (visit_id, calendar_ref, department, slot, reason,
                 ticket, ticket_expires_at, decided, booked, refused, checked_with, name, date_of_birth)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
              [
                sample.visitId,
                calendarRef,
                sample.department,
                sample.slot,
                sample.reason,
                sample.ticket,
                sample.ticketExpiresAt,
                sample.decided,
                sample.booked,
                sample.refused,
                sample.checkedWith,
                sample.name,
                sample.dateOfBirth,
              ],
            );
        await client.query("COMMIT");
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Hospital storage operation failed");
      } finally {
        client.release();
      }
    },
    async samples(calendarRef) {
      return (
        await query<VisitFacts>(
          `SELECT ${sampleColumns} FROM hospital_sample_visits WHERE calendar_ref = $1`,
          [calendarRef],
        )
      ).rows;
    },
    async decideSample(visitId, verified) {
      const result = await query(
        `UPDATE hospital_sample_visits SET decided = true, refused = NOT $2::boolean,
           checked_with = 'STAFF' WHERE visit_id = $1 AND NOT decided`,
        [visitId, verified],
      );
      return result.rowCount === 1;
    },
  };
}
