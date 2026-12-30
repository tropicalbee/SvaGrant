import { createHash } from "node:crypto";

import type { Pool } from "pg";
import { expect, test } from "vitest";

import { createChallengeStore } from "../src/index.js";

function recorder() {
  const calls: unknown[][] = [];
  const pool = {
    query(...args: unknown[]) {
      calls.push(args);
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  } as unknown as Pool;
  return { pool, calls };
}

test("VC-08: issues 1000 distinct unpredictable nonce-shaped values and stores only hashes", async () => {
  const { pool, calls } = recorder();
  const now = new Date("2026-12-04T00:00:00Z");
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 60,
    now: () => now,
  });
  const nonces = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const issued = await store.issue(`request-${i}`);
    expect(issued.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.expiresAt).toEqual(new Date(now.getTime() + 60000));
    nonces.add(issued.nonce);
    const params = calls[i]![1] as unknown[];
    expect(params).toEqual([
      "hospital",
      createHash("sha256").update(issued.nonce).digest("hex"),
      `request-${i}`,
      issued.expiresAt,
    ]);
    expect(JSON.stringify(calls[i]).includes(issued.nonce)).toBe(false);
  }
  expect(nonces.size).toBe(1000);
});

test("VC-08: invalid verifier IDs and TTLs are configuration errors before queries", () => {
  const { pool, calls } = recorder();
  for (const verifierId of ["", " ", null, 4]) {
    expect(() =>
      createChallengeStore(pool, {
        verifierId: verifierId as string,
        ttlSeconds: 60,
      }),
    ).toThrow("Invalid challenge configuration");
  }
  for (const ttlSeconds of [0, -1, 601, 1.5, NaN, Infinity]) {
    expect(() =>
      createChallengeStore(pool, {
        verifierId: "hospital",
        ttlSeconds,
      }),
    ).toThrow("Invalid challenge configuration");
  }
  for (const ttlSeconds of [1, 600]) {
    expect(() =>
      createChallengeStore(pool, {
        verifierId: "hospital",
        ttlSeconds,
      }),
    ).not.toThrow();
  }
  expect(calls).toEqual([]);
});

test("VC-08: malformed nonce is rejected without touching the pool", async () => {
  const { pool, calls } = recorder();
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 60,
  });
  for (const nonce of [
    "",
    "a".repeat(42),
    "a".repeat(44),
    "!".repeat(43),
    "a".repeat(42) + "=",
    null,
    123,
  ]) {
    expect(await store.consume(nonce as string)).toEqual({
      ok: false,
      code: "NONCE_REPLAY",
    });
  }
  expect(calls).toEqual([]);
});

test("VC-08: empty storage result maps to the fixed rejection with hashed parameters", async () => {
  const { pool, calls } = recorder();
  const now = new Date("2026-12-04T00:00:00Z");
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 60,
    now: () => now,
  });
  const nonce = "a".repeat(43);
  expect(await store.consume(nonce)).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]![1]).toEqual([
    "hospital",
    createHash("sha256").update(nonce).digest("hex"),
    now,
  ]);
});

test("VC-08: invalid clock and request refs fail without querying storage", async () => {
  const { pool, calls } = recorder();
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 60,
    now: () => new Date(NaN),
  });
  await expect(store.issue("valid-reference")).rejects.toThrow(
    "Invalid challenge clock",
  );
  await expect(store.issue(" ")).rejects.toThrow("Invalid challenge request");
  expect(await store.consume("a".repeat(43))).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
  expect(calls).toEqual([]);
});

test("VC-08: consumeHash passes the stored digest unchanged and maps the returned request", async () => {
  const calls: unknown[][] = [];
  const pool = {
    query(...args: unknown[]) {
      calls.push(args);
      return Promise.resolve({ rows: [{ request_ref: "hash-request" }] });
    },
  } as unknown as Pool;
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 60,
  });
  const now = new Date("2026-12-04T00:00:00Z");
  const hash = createHash("sha256").update("a".repeat(43)).digest("hex");
  expect(await store.consumeHash("hospital", hash, now)).toEqual({
    ok: true,
    requestRef: "hash-request",
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]![1]).toEqual(["hospital", hash, now]);
});

test("VC-08: consumeHash refuses invalid hash, verifier or time before storage", async () => {
  const { pool, calls } = recorder();
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 60,
  });
  const now = new Date("2026-12-04T00:00:00Z");
  for (const hash of [
    "",
    "a".repeat(63),
    "a".repeat(65),
    "G".repeat(64),
    null,
    1,
  ])
    expect(await store.consumeHash("hospital", hash as string, now)).toEqual({
      ok: false,
      code: "NONCE_REPLAY",
    });
  expect(await store.consumeHash("attendant", "a".repeat(64), now)).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
  expect(
    await store.consumeHash("hospital", "a".repeat(64), new Date(NaN)),
  ).toEqual({ ok: false, code: "NONCE_REPLAY" });
  expect(
    await store.consumeHash(
      "hospital",
      "a".repeat(64),
      null as unknown as Date,
    ),
  ).toEqual({ ok: false, code: "NONCE_REPLAY" });
  expect(calls).toEqual([]);
});

test("VC-08: consumeHash maps an empty storage answer or error to fixed rejection", async () => {
  const now = new Date("2026-12-04T00:00:00Z");
  const { pool } = recorder();
  const empty = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 60,
  });
  expect(await empty.consumeHash("hospital", "a".repeat(64), now)).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
  const broken = createChallengeStore(
    {
      query() {
        return Promise.reject(new Error("TEST_PRIVATE_DATABASE"));
      },
    } as unknown as Pool,
    { verifierId: "hospital", ttlSeconds: 60 },
  );
  expect(await broken.consumeHash("hospital", "a".repeat(64), now)).toEqual({
    ok: false,
    code: "NONCE_REPLAY",
  });
});

test("ISSUE-046 CONS-03: an expiry limit caps the challenge and never extends it", async () => {
  const { pool, calls } = recorder();
  const now = new Date("2026-12-04T00:00:00Z");
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 300,
    now: () => now,
  });
  const after = (ms: number) => new Date(now.getTime() + ms);
  for (const [limit, expected] of [
    [after(1), after(1)],
    [after(60_000), after(60_000)],
    [after(900_000), after(300_000)],
  ] as const) {
    expect((await store.issue("request", limit)).expiresAt).toEqual(expected);
    expect((calls.at(-1)![1] as unknown[])[3]).toEqual(expected);
  }
});

test("ISSUE-046 CONS-03: a past or invalid expiry limit is refused before storage", async () => {
  const { pool, calls } = recorder();
  const now = new Date("2026-12-04T00:00:00Z");
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 300,
    now: () => now,
  });
  for (const limit of [
    now,
    new Date(now.getTime() - 1),
    new Date(NaN),
    "2027-01-01T00:00:00Z" as unknown as Date,
  ])
    await expect(store.issue("request", limit)).rejects.toThrow(
      "Invalid challenge request",
    );
  expect(calls).toEqual([]);
});

test("a longer lifetime for one request still ends with the consent and never passes a day", async () => {
  const { pool } = recorder();
  const now = new Date("2026-12-04T00:00:00Z");
  const store = createChallengeStore(pool, {
    verifierId: "hospital",
    ttlSeconds: 300,
    now: () => now,
  });
  const after = (seconds: number) => new Date(now.getTime() + seconds * 1000);
  expect((await store.issue("r", after(3600), 86400)).expiresAt).toEqual(
    after(3600),
  );
  expect((await store.issue("r", after(200000), 86400)).expiresAt).toEqual(
    after(86400),
  );
  expect((await store.issue("r", after(3600))).expiresAt).toEqual(after(300));
  for (const seconds of [86401, 0, 1.5])
    await expect(store.issue("r", after(3600), seconds)).rejects.toThrow(
      "Invalid challenge request",
    );
});
