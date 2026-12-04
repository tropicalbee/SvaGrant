import { createHash, randomBytes } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";

import { createChallengeStore } from "../src/index.js";

let pool: pg.Pool;
let current = new Date("2026-12-04T00:00:00Z");
const clock = () => new Date(current);
const store = () =>
  createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 60,
    now: clock,
  });

beforeAll(async () => {
  const connectionString = process.env.SVAGRANT_TEST_DATABASE_URL;
  if (!connectionString)
    throw new Error("SVAGRANT_TEST_DATABASE_URL is required");
  const schema = `challenge_test_${randomBytes(12).toString("hex")}`;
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
  await store().migrate();
  await store().migrate();
});
afterAll(async () => {
  if (pool) await pool.end();
});

test("VC-08: exactly one of 20 concurrent consumers wins on 10 connections", async () => {
  const service = store();
  const { nonce } = await service.issue("concurrent-request");
  const results = await Promise.all(
    Array.from({ length: 20 }, () => service.consume(nonce)),
  );
  expect(results.filter((result) => result.ok)).toEqual([
    { ok: true, requestRef: "concurrent-request" },
  ]);
  expect(results.filter((result) => !result.ok)).toEqual(
    Array.from({ length: 19 }, () => ({ ok: false, code: "NONCE_REPLAY" })),
  );
});

test("VC-08: sequential second consumption is rejected", async () => {
  const service = store();
  const { nonce } = await service.issue("sequential-request");
  expect(await service.consume(nonce)).toEqual({
    ok: true,
    requestRef: "sequential-request",
  });
  expect(await service.consume(nonce)).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
});

test("VC-08: expiry is strict, with acceptance one second before it", async () => {
  const service = store();
  const before = await service.issue("before-expiry");
  const boundary = await service.issue("at-expiry");
  const expired = await service.issue("after-expiry");
  current = new Date(before.expiresAt.getTime() - 1000);
  expect(await service.consume(before.nonce)).toEqual({
    ok: true,
    requestRef: "before-expiry",
  });
  current = boundary.expiresAt;
  expect(await service.consume(boundary.nonce)).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
  current = new Date(expired.expiresAt.getTime() + 1000);
  expect(await service.consume(expired.nonce)).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
});

test("VC-08: another verifier cannot consume the nonce or prevent the owner consuming it", async () => {
  const service = store();
  const { nonce } = await service.issue("cross-verifier");
  const other = createChallengeStore(pool, {
    verifierId: "attendant",
    ttlSeconds: 60,
    now: clock,
  });
  expect(await other.consume(nonce)).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
  expect(await service.consume(nonce)).toEqual({
    ok: true,
    requestRef: "cross-verifier",
  });
});

test("VC-08: unknown and malformed nonces return the same rejection", async () => {
  expect(await store().consume(randomBytes(32).toString("base64url"))).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
  expect(await store().consume("malformed")).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
});

test("VC-08: database stores SHA-256 and no plaintext nonce in any column", async () => {
  const { nonce } = await store().issue("storage-probe");
  const hash = createHash("sha256").update(nonce).digest("hex");
  const result = await pool.query<Record<string, unknown>>(
    "SELECT * FROM challenges WHERE verifier_id = $1 AND nonce_hash = $2",
    ["hospital", hash],
  );
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]!.nonce_hash === hash).toBe(true);
  for (const value of Object.values(result.rows[0]!))
    expect(String(value).includes(nonce)).toBe(false);
});
