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
    Array.from({ length: 5 }, () => repository.recordFailure(account.id, now)),
  );
  const locked = (await repository.findAccountById(account.id))!;
  expect(locked.failedAttempts).toBe(5);
  expect(locked.lockedUntil).toEqual(new Date(now.getTime() + 900000));
  expect(
    await repository.createSession(account.id, hash(token()), now),
  ).toBeUndefined();
  const after = new Date(now.getTime() + 900000);
  await repository.recordFailure(account.id, after);
  const reset = (await repository.findAccountById(account.id))!;
  expect(reset.failedAttempts).toBe(1);
  expect(reset.lockedUntil).toBe(null);
  expect(
    (await repository.createSession(account.id, hash(token()), after))!
      .accountId,
  ).toBe(account.id);
});
