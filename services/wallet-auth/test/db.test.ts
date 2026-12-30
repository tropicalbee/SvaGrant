import { createHash, randomBytes } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";

import { createApprovalRequest } from "../src/approvals.js";
import { createPgRepository, type Repository } from "../src/repository.js";
import { seedAccount } from "../src/seed.js";

let pool: pg.Pool;
let repository: Repository;
const now = new Date("2026-12-04T00:00:00Z");
const hash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const token = () => randomBytes(32).toString("base64url");

beforeAll(async () => {
  const connectionString = process.env.SVAGRANT_TEST_DATABASE_URL;
  if (!connectionString)
    throw new Error("SVAGRANT_TEST_DATABASE_URL is required");
  const schema = `wallet_auth_test_${randomBytes(12).toString("hex")}`;
  const admin = new pg.Pool({ connectionString });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  pool = new pg.Pool({
    connectionString,
    max: 10,
    options: `-c search_path=${schema}`,
  });
  repository = createPgRepository(pool);
  await repository.migrate();
  await repository.migrate();
  await seedAccount(repository, "meera", "TEST_PRIVATE_DB_MEERA_PASSWORD");
  await seedAccount(repository, "tara", "TEST_PRIVATE_DB_TARA_PASSWORD");
});
afterAll(async () => {
  if (pool) await pool.end();
});

test("CONS-05: accounts and sessions round-trip with only token hashes stored", async () => {
  const account = (await repository.findAccount("meera"))!;
  expect((await repository.findAccountById(account.id))!.profileId).toBe(
    "meera",
  );
  expect(await repository.findAccount("unknown")).toBeUndefined();
  expect(
    await repository.createAccount("meera", "replacement"),
  ).toBeUndefined();
  const raw = token();
  const session = await repository.createSession(account.id, hash(raw), now);
  expect(session!.expiresAt).toEqual(new Date(now.getTime() + 1800000));
  expect(session!.reauthenticatedAt).toBe(null);
  expect((await repository.findSession(hash(raw)))!.accountId).toBe(account.id);
  const rows = (
    await pool.query<Record<string, unknown>>(
      "SELECT * FROM wallet_sessions WHERE token_hash = $1",
      [hash(raw)],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  for (const value of Object.values(rows[0]!))
    expect(String(value).includes(raw)).toBe(false);
  expect(rows[0]!.token_hash === hash(raw)).toBe(true);
  expect(await repository.reauthenticate(hash(raw), now)).toBe(true);
  expect((await repository.findSession(hash(raw)))!.reauthenticatedAt).toEqual(
    now,
  );
  await repository.revokeSession(hash(raw), now);
  expect((await repository.findSession(hash(raw)))!.revokedAt).toEqual(now);
  expect(await repository.reauthenticate(hash(raw), now)).toBe(false);
  expect(await repository.reauthenticate(hash(token()), now)).toBe(false);
});

test("CONS-04: two concurrent approvals commit exactly one bound event", async () => {
  const account = (await repository.findAccount("tara"))!;
  const raw = token();
  await repository.createSession(account.id, hash(raw), now);
  await repository.reauthenticate(hash(raw), now);
  const request = await createApprovalRequest(repository, {
    subjectProfileId: "tara",
    requestRef: "TEST_REQUEST_REF",
    expiresAt: new Date(now.getTime() + 3600000),
  });
  const results = await Promise.all([
    repository.approve(hash(raw), request.id, now),
    repository.approve(hash(raw), request.id, now),
  ]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  expect(results.filter((result) => !result.ok)).toEqual([
    { ok: false, error: "REQUEST_NOT_FOUND" },
  ]);
  const events = (
    await pool.query<{
      account_id: string;
      request_id: string;
      approved_at: Date;
    }>("SELECT * FROM wallet_approval_events WHERE request_id = $1", [
      request.id,
    ])
  ).rows;
  expect(events).toHaveLength(1);
  expect(events[0]!.account_id).toBe(account.id);
  expect(events[0]!.request_id).toBe(request.id);
  expect(events[0]!.approved_at).toEqual(now);
  const saved = (
    await pool.query<{ request_ref: string; decided_at: Date }>(
      "SELECT * FROM wallet_approval_requests WHERE id = $1",
      [request.id],
    )
  ).rows[0]!;
  expect(saved.request_ref).toBe("TEST_REQUEST_REF");
  expect(saved.decided_at).toEqual(now);
});

test("CONS-04: database approval policy rejects cross-subject stale expired and revoked authority", async () => {
  const meera = (await repository.findAccount("meera"))!;
  const tara = (await repository.findAccount("tara"))!;
  const meeraToken = hash(token());
  const taraToken = hash(token());
  await repository.createSession(meera.id, meeraToken, now);
  await repository.createSession(tara.id, taraToken, now);
  await repository.reauthenticate(meeraToken, now);
  const request = await repository.createRequest(
    tara.id,
    "negative-request",
    new Date(now.getTime() + 3600000),
  );
  expect(await repository.approve(meeraToken, request.id, now)).toEqual({
    ok: false,
    error: "NOT_SUBJECT",
  });
  expect(await repository.approve(taraToken, request.id, now)).toEqual({
    ok: false,
    error: "REAUTH_REQUIRED",
  });
  await repository.reauthenticate(taraToken, now);
  expect(
    await repository.approve(
      taraToken,
      request.id,
      new Date(now.getTime() + 301000),
    ),
  ).toEqual({ ok: false, error: "REAUTH_REQUIRED" });
  const expired = await repository.createRequest(tara.id, "expired", now);
  expect(await repository.approve(taraToken, expired.id, now)).toEqual({
    ok: false,
    error: "REQUEST_NOT_FOUND",
  });
  const expiry = new Date(now.getTime() + 1800000);
  expect(await repository.reauthenticate(taraToken, expiry)).toBe(false);
  expect(await repository.approve(taraToken, request.id, expiry)).toEqual({
    ok: false,
    error: "SESSION_INVALID",
  });
  await repository.revokeSession(taraToken, now);
  expect(await repository.approve(taraToken, request.id, now)).toEqual({
    ok: false,
    error: "SESSION_INVALID",
  });
  expect(await repository.approve(hash(token()), request.id, now)).toEqual({
    ok: false,
    error: "SESSION_INVALID",
  });
  expect(
    (
      await pool.query(
        "SELECT id FROM wallet_approval_events WHERE request_id = $1",
        [request.id],
      )
    ).rows,
  ).toEqual([]);
});

test("CONS-05: parallel failed logins lock atomically and expire after 15 minutes", async () => {
  const account = (await repository.findAccount("meera"))!;
  await repository.createSession(account.id, hash(token()), now);
  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      repository.recordFailure(account.id, hash(`source-${index}`), now),
    ),
  );
  const locked = (await repository.findAccountById(account.id))!;
  expect(locked.failedAttempts).toBe(20);
  expect(locked.lockedUntil).toEqual(new Date(now.getTime() + 900000));
  expect(
    await repository.createSession(account.id, hash(token()), now),
  ).toBeUndefined();
  const after = new Date(now.getTime() + 900000);
  await repository.recordFailure(account.id, hash("source-after-lock"), after);
  const reset = (await repository.findAccountById(account.id))!;
  expect(reset.failedAttempts).toBe(1);
  expect(reset.lockedUntil).toBe(null);
  expect(
    (await repository.createSession(account.id, hash(token()), after))!
      .accountId,
  ).toBe(account.id);
});

interface StoredSourceFailure {
  accountId: string;
  sourceHash: string;
  failures: number;
  nextAllowedAt: Date | null;
}

async function lockoutAccount() {
  const template = (await repository.findAccount("meera"))!;
  return (await repository.createAccount(
    `lockout-${token()}`,
    template.passwordHash,
  ))!;
}

async function sourceRows(accountId: string) {
  return (
    await pool.query<StoredSourceFailure>(
      `SELECT account_id AS "accountId", source_hash AS "sourceHash",
        failures, next_allowed_at AS "nextAllowedAt"
      FROM wallet_login_failures WHERE account_id = $1 ORDER BY source_hash`,
      [accountId],
    )
  ).rows;
}

test("WAL-LOCK-09_CONS-05_database_source_backoff_doubles_and_caps_at_15_minutes", async () => {
  const account = await lockoutAccount();
  const sourceA = hash("203.0.113.10");
  const sourceB = hash("203.0.113.11");
  const delays = [
    0, 0, 1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 512000,
    900000, 900000,
  ];
  let clock = new Date(now);
  expect(await repository.sourceAllowed(account.id, sourceA, clock)).toBe(true);
  for (const [index, delay] of delays.entries()) {
    await repository.recordFailure(account.id, sourceA, clock);
    const rows = await sourceRows(account.id);
    expect(rows).toEqual([
      {
        accountId: account.id,
        sourceHash: sourceA,
        failures: index + 1,
        nextAllowedAt: delay ? new Date(clock.getTime() + delay) : null,
      },
    ]);
    expect((await repository.findAccountById(account.id))!.failedAttempts).toBe(
      index + 1,
    );
    expect(await repository.sourceAllowed(account.id, sourceB, clock)).toBe(
      true,
    );
    if (delay) {
      expect(
        await repository.sourceAllowed(
          account.id,
          sourceA,
          new Date(clock.getTime() + delay - 1),
        ),
      ).toBe(false);
      clock = new Date(clock.getTime() + delay);
    }
    expect(await repository.sourceAllowed(account.id, sourceA, clock)).toBe(
      true,
    );
  }
  const stored = JSON.stringify(await sourceRows(account.id));
  expect(stored).not.toContain("203.0.113.10");
  expect(stored).not.toContain("203.0.113.11");
  expect((await repository.findAccountById(account.id))!.lockedUntil).toBe(
    null,
  );
});

test("WAL-LOCK-10_CONS-05_database_clear_source_preserves_other_sources_and_accounts", async () => {
  const account = await lockoutAccount();
  const other = await lockoutAccount();
  const sourceA = hash("203.0.113.20");
  const sourceB = hash("203.0.113.21");
  for (let index = 0; index < 3; index++) {
    await repository.recordFailure(account.id, sourceA, now);
    await repository.recordFailure(other.id, sourceA, now);
  }
  for (let index = 0; index < 2; index++)
    await repository.recordFailure(account.id, sourceB, now);
  const beforeB = (await sourceRows(account.id)).find(
    (row) => row.sourceHash === sourceB,
  )!;
  const beforeOther = await sourceRows(other.id);
  await repository.clearSource(account.id, sourceA);
  expect(await sourceRows(account.id)).toEqual([beforeB]);
  expect(await sourceRows(other.id)).toEqual(beforeOther);
  expect(await repository.sourceAllowed(account.id, sourceA, now)).toBe(true);
  expect(await repository.sourceAllowed(other.id, sourceA, now)).toBe(false);
  expect((await repository.findAccountById(account.id))!.failedAttempts).toBe(
    5,
  );
});

test("WAL-LOCK-11_CONS-05_database_pair_only_failures_do_not_lock_the_account", async () => {
  const account = await lockoutAccount();
  const source = hash("203.0.113.30");
  await Promise.all(
    Array.from({ length: 20 }, () =>
      repository.recordPairFailure(account.id, source, now),
    ),
  );
  expect(await sourceRows(account.id)).toEqual([
    {
      accountId: account.id,
      sourceHash: source,
      failures: 20,
      nextAllowedAt: new Date(now.getTime() + 900000),
    },
  ]);
  const stored = (await repository.findAccountById(account.id))!;
  expect(stored.failedAttempts).toBe(0);
  expect(stored.lockedUntil).toBe(null);
  expect(await repository.sourceAllowed(account.id, source, now)).toBe(false);
  expect(
    await repository.sourceAllowed(account.id, hash("203.0.113.31"), now),
  ).toBe(true);
  expect(
    (await repository.createSession(account.id, hash(token()), now))!.accountId,
  ).toBe(account.id);
});

test("WAL-LOCK-12_CONS-05_database_20_distinct_sources_lock_until_the_exact_boundary", async () => {
  const account = await lockoutAccount();
  const sessionHash = hash(token());
  await repository.createSession(account.id, sessionHash, now);
  for (let index = 0; index < 19; index++)
    await repository.recordFailure(account.id, hash(`spread-${index}`), now);
  const before = (await repository.findAccountById(account.id))!;
  expect(before.failedAttempts).toBe(19);
  expect(before.lockedUntil).toBe(null);
  await repository.recordFailure(account.id, hash("spread-19"), now);
  const locked = (await repository.findAccountById(account.id))!;
  expect(locked.failedAttempts).toBe(20);
  expect(locked.lockedUntil).toEqual(new Date(now.getTime() + 900000));
  expect(await sourceRows(account.id)).toHaveLength(20);
  expect(
    await repository.sourceAllowed(account.id, hash("fresh-source"), now),
  ).toBe(true);
  const justBefore = new Date(now.getTime() + 899999);
  expect(
    await repository.createSession(account.id, hash(token()), justBefore),
  ).toBeUndefined();
  expect(await repository.reauthenticate(sessionHash, justBefore)).toBe(false);
  const boundary = new Date(now.getTime() + 900000);
  expect(await repository.reauthenticate(sessionHash, boundary)).toBe(true);
  expect(
    (await repository.createSession(account.id, hash(token()), boundary))!
      .accountId,
  ).toBe(account.id);
  expect((await repository.findAccountById(account.id))!.failedAttempts).toBe(
    0,
  );
});

test("H3-GUEST database guests keep persona and end time under the cap", async () => {
  const guest = (persona: "meera" | "tara") => ({
    persona,
    profileId: `${persona}-${randomBytes(12).toString("hex")}`,
    passwordHash: "not-a-real-hash",
  });
  const expiresAt = new Date(now.getTime() + 86400000);
  expect((await repository.findAccount("meera"))!.persona).toBe("meera");
  const made = await repository.createGuests(
    [guest("meera"), guest("tara")],
    expiresAt,
    now,
    1,
  );
  expect(made!.map((account) => [account.persona, account.expiresAt])).toEqual([
    ["meera", expiresAt],
    ["tara", expiresAt],
  ]);
  expect(
    await repository.createGuests(
      [guest("meera"), guest("tara")],
      expiresAt,
      now,
      1,
    ),
  ).toBeUndefined();
  const seeded = (await repository.findAccount("meera"))!;
  await repository.expireAccounts([made![0]!.id, seeded.id], now);
  expect((await repository.findAccountById(made![0]!.id))!.expiresAt).toEqual(
    now,
  );
  // A seeded account never ends.
  expect((await repository.findAccountById(seeded.id))!.expiresAt).toBeNull();
});
