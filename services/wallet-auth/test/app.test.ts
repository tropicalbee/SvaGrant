import { createHash, createHmac, randomUUID } from "node:crypto";
import { Writable } from "node:stream";

import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";

import { buildWalletAuthApp, tokenHash } from "../src/app.js";
import { createApprovalRequest } from "../src/approvals.js";
import { loadSourceKey } from "../src/config.js";
import { hashPassword } from "../src/passwords.js";
import * as passwordFunctions from "../src/passwords.js";
import { seedAccount } from "../src/seed.js";
import { memoryRepository } from "./memory-repository.js";

const passwords = {
  meera: "TEST_PRIVATE_MEERA_PASSWORD_52A0",
  tara: "TEST_PRIVATE_TARA_PASSWORD_83B1",
};
const sourceKey = "TEST_PRIVATE_WALLET_SOURCE_KEY_9F2C";
const sourceDigest = (source: string) =>
  createHmac("sha256", sourceKey).update(source).digest("hex");
let hashes: Record<"meera" | "tara", string>;
let memory: ReturnType<typeof memoryRepository>;
let app: ReturnType<typeof buildWalletAuthApp>;
let now: Date;
let logs: string[];

beforeAll(async () => {
  hashes = {
    meera: await hashPassword(passwords.meera),
    tara: await hashPassword(passwords.tara),
  };
});
beforeEach(async () => {
  now = new Date("2026-12-04T00:00:00Z");
  memory = memoryRepository();
  for (const profile of ["meera", "tara"] as const)
    await memory.repository.createAccount(profile, hashes[profile]);
  logs = [];
  app = buildWalletAuthApp({
    repository: memory.repository,
    sourceKey,
    now: () => now,
    // These tests drive the login backoff far past the per-address limit,
    // which has its own tests.
    rateLimit: false,
    logStream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs.push(chunk.toString());
        callback();
      },
    }),
  });
});
afterEach(async () => {
  await app.close();
});

async function login(profile: "meera" | "tara" = "meera") {
  const response = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: { profileId: profile, password: passwords[profile] },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json<{ token: string; expiresAt: string }>();
  expect(/^[A-Za-z0-9_-]{43}$/.test(body.token)).toBe(true);
  return body.token;
}
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
async function reauth(token: string, profile: "meera" | "tara" = "meera") {
  const response = await app.inject({
    method: "POST",
    url: "/v1/sessions/reauth",
    headers: auth(token),
    payload: { password: passwords[profile] },
  });
  expect(response.statusCode).toBe(204);
}
async function approval(profile = "tara", ttl = 3600000) {
  return createApprovalRequest(memory.repository, {
    subjectProfileId: profile,
    requestRef: randomUUID(),
    expiresAt: new Date(now.getTime() + ttl),
  });
}
const approve = (token: string, requestId: string) =>
  app.inject({
    method: "POST",
    url: `/v1/approval-requests/${requestId}/approve`,
    headers: auth(token),
  });

test("CONS-04: Meera cannot approve Tara's request even after reauthentication", async () => {
  const token = await login();
  await reauth(token);
  const request = await approval();
  const response = await approve(token, request.id);
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "NOT_SUBJECT" });
  expect(memory.events).toEqual([]);
});

test("CONS-05: separate password logins isolate profiles and preserve existing sessions", async () => {
  const meera = await login();
  const wrong = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: { profileId: "tara", password: passwords.meera },
  });
  expect(wrong.statusCode).toBe(401);
  expect(wrong.json()).toEqual({ error: "AUTHENTICATION_FAILED" });
  const tara = await login("tara");
  expect(meera === tara).toBe(false);
  for (const [token, profileId] of [
    [meera, "meera"],
    [tara, "tara"],
  ]) {
    const response = await app.inject({
      method: "GET",
      url: "/v1/sessions/current",
      headers: auth(token!),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ profileId: string }>().profileId).toBe(profileId);
  }
});

test("CONS-05: body query and path profile injection cannot change session authority", async () => {
  const token = await login();
  await reauth(token);
  const request = await approval("meera");
  const attempts = [
    { method: "GET" as const, url: "/v1/sessions/current?profileId=tara" },
    { method: "GET" as const, url: "/v1/sessions/current/tara" },
    {
      method: "POST" as const,
      url: "/v1/sessions/reauth",
      payload: { password: passwords.meera, profileId: "tara" },
    },
    {
      method: "DELETE" as const,
      url: "/v1/sessions/current",
      payload: { profileId: "tara" },
    },
    {
      method: "POST" as const,
      url: `/v1/approval-requests/${request.id}/approve`,
      payload: { profileId: "tara" },
    },
    {
      method: "POST" as const,
      url: `/v1/approval-requests/${request.id}/approve?profileId=tara`,
    },
  ];
  for (const attempt of attempts) {
    const response = await app.inject({ ...attempt, headers: auth(token) });
    expect([400, 404].includes(response.statusCode)).toBe(true);
  }
  expect(memory.events).toEqual([]);
  const response = await app.inject({
    method: "GET",
    url: "/v1/sessions/current",
    headers: auth(token),
  });
  expect(response.json<{ profileId: string }>().profileId).toBe("meera");
});

test("CONS-04: own-subject approval requires reauth, succeeds at five minutes, and is single-use", async () => {
  const token = await login("tara");
  const request = await approval();
  const missing = await approve(token, request.id);
  expect(missing.statusCode).toBe(403);
  expect(missing.json()).toEqual({ error: "REAUTH_REQUIRED" });
  await reauth(token, "tara");
  now = new Date(now.getTime() + 300000);
  const success = await approve(token, request.id);
  expect(success.statusCode).toBe(201);
  expect(memory.events).toHaveLength(1);
  expect(
    memory.events[0]!.id ===
      success.json<{ approvalEventId: string }>().approvalEventId,
  ).toBe(true);
  expect(memory.events[0]!.accountId).toBe(
    (await memory.repository.findAccount("tara"))!.id,
  );
  expect(memory.events[0]!.requestId).toBe(request.id);
  expect(memory.events[0]!.approvedAt).toEqual(now);
  const repeat = await approve(token, request.id);
  expect(repeat.statusCode).toBe(404);
  expect(repeat.json()).toEqual({ error: "REQUEST_NOT_FOUND" });
  expect(memory.events).toHaveLength(1);
});

test("CONS-04: reauthentication at five minutes and one second is stale", async () => {
  const token = await login("tara");
  await reauth(token, "tara");
  const request = await approval();
  now = new Date(now.getTime() + 301000);
  const response = await approve(token, request.id);
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "REAUTH_REQUIRED" });
  expect(memory.events).toEqual([]);
});

test("CONS-04: future reauthentication cannot authorize approval", async () => {
  const token = await login("tara");
  await reauth(token, "tara");
  const request = await approval();
  now = new Date(now.getTime() - 1000);
  const response = await approve(token, request.id);
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "REAUTH_REQUIRED" });
  expect(memory.events).toEqual([]);
});

test("CONS-04: unknown and expired requests return REQUEST_NOT_FOUND", async () => {
  const token = await login("tara");
  await reauth(token, "tara");
  const request = await approval("tara", 1000);
  now = request.expiresAt;
  for (const id of [request.id, randomUUID()]) {
    const response = await approve(token, id);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "REQUEST_NOT_FOUND" });
  }
  expect(memory.events).toEqual([]);
});

test("CONS-05: session expiry is absolute at 30 minutes even after reauth", async () => {
  const token = await login();
  now = new Date(now.getTime() + 1799000);
  await reauth(token);
  expect(
    (
      await app.inject({
        method: "GET",
        url: "/v1/sessions/current",
        headers: auth(token),
      })
    ).statusCode,
  ).toBe(200);
  now = new Date(now.getTime() + 1000);
  for (const method of ["GET", "DELETE"] as const) {
    const response = await app.inject({
      method,
      url: "/v1/sessions/current",
      headers: auth(token),
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "SESSION_INVALID" });
  }
  const response = await approve(token, (await approval("meera")).id);
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: "SESSION_INVALID" });
});

test("CONS-05: logout revokes only that token, including for reauth and approvals", async () => {
  const first = await login();
  const second = await login();
  const tara = await login("tara");
  const logout = await app.inject({
    method: "DELETE",
    url: "/v1/sessions/current",
    headers: auth(first),
  });
  expect(logout.statusCode).toBe(204);
  expect(
    (
      await app.inject({
        method: "GET",
        url: "/v1/sessions/current",
        headers: auth(first),
      })
    ).statusCode,
  ).toBe(401);
  for (const token of [second, tara])
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/sessions/current",
          headers: auth(token),
        })
      ).statusCode,
    ).toBe(200);
  const reauthentication = await app.inject({
    method: "POST",
    url: "/v1/sessions/reauth",
    headers: auth(first),
    payload: { password: passwords.meera },
  });
  expect(reauthentication.statusCode).toBe(401);
  expect((await approve(first, (await approval("meera")).id)).statusCode).toBe(
    401,
  );
});

test("CONS-05: missing unknown and malformed bearer tokens fail identically", async () => {
  const request = await approval();
  for (const authorization of [
    undefined,
    `Bearer ${"a".repeat(43)}`,
    "Bearer invalid",
    "Basic abc",
  ]) {
    for (const route of [
      { method: "GET" as const, url: "/v1/sessions/current" },
      { method: "DELETE" as const, url: "/v1/sessions/current" },
      {
        method: "POST" as const,
        url: "/v1/sessions/reauth",
        payload: { password: passwords.meera },
      },
      {
        method: "POST" as const,
        url: `/v1/approval-requests/${request.id}/approve`,
      },
    ]) {
      const response = await app.inject({
        ...route,
        headers: authorization ? { authorization } : {},
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "SESSION_INVALID" });
    }
  }
});

test("WAL-LOCK-04_CONS-05_twenty_sources_lock_for_15_minutes_and_recover_at_boundary", async () => {
  const failures = [];
  for (let i = 0; i < 20; i++) {
    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      remoteAddress: `192.0.2.${i + 1}`,
      payload: { profileId: "meera", password: "wrong" },
    });
    expect(response.statusCode).toBe(401);
    failures.push(response.body);
  }
  expect((await memory.repository.findAccount("meera"))!.failedAttempts).toBe(
    20,
  );
  const locked = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: { profileId: "meera", password: passwords.meera },
  });
  const unknown = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: { profileId: "unknown", password: "wrong" },
  });
  expect(locked.statusCode).toBe(401);
  expect(unknown.statusCode).toBe(401);
  expect(new Set([...failures, locked.body, unknown.body]).size).toBe(1);
  now = new Date(now.getTime() + 899000);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/v1/sessions",
        payload: { profileId: "meera", password: passwords.meera },
      })
    ).statusCode,
  ).toBe(401);
  now = new Date(now.getTime() + 1000);
  await login();
  expect((await memory.repository.findAccount("meera"))!.failedAttempts).toBe(
    0,
  );
}, 30000);

test.each(["unknown", "locked"] as const)(
  "CONS-05: %s login branch performs one real password check",
  async (branch) => {
    if (branch === "locked") {
      const account = (await memory.repository.findAccount("meera"))!;
      for (let i = 0; i < 20; i++)
        await memory.repository.recordFailure(
          account.id,
          sourceDigest(`192.0.2.${i + 1}`),
          now,
        );
    }
    const check = vi.spyOn(passwordFunctions, "verifyPassword");
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/sessions",
        payload: {
          profileId: branch === "unknown" ? "unknown" : "meera",
          password: passwords.meera,
        },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "AUTHENTICATION_FAILED" });
      // spyOn forwards to the actual scrypt verifier; no result is stubbed.
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
  },
);

const sourceA = "192.0.2.100";
const sourceB = "192.0.2.101";
const sourceLogin = (
  source: string,
  candidate = "wrong",
  profileId = "meera",
) =>
  app.inject({
    method: "POST",
    url: "/v1/sessions",
    remoteAddress: source,
    payload: { profileId, password: candidate },
  });
const sourceReauth = (token: string, source: string, candidate = "wrong") =>
  app.inject({
    method: "POST",
    url: "/v1/sessions/reauth",
    remoteAddress: source,
    headers: auth(token),
    payload: { password: candidate },
  });

test("WAL-LOCK-01_CONS-05_waiting_source_does_not_block_another_source_or_store_raw_ips", async () => {
  for (let i = 0; i < 3; i++)
    expect((await sourceLogin(sourceA)).statusCode).toBe(401);
  expect((await sourceLogin(sourceA, passwords.meera)).statusCode).toBe(401);
  expect((await sourceLogin(sourceB, passwords.meera)).statusCode).toBe(201);
  const account = (await memory.repository.findAccount("meera"))!;
  expect(memory.sourceFailures.size).toBe(1);
  expect(
    memory.sourceFailures.get(`${account.id}:${sourceDigest(sourceA)}`),
  ).toEqual({
    accountId: account.id,
    sourceHash: sourceDigest(sourceA),
    failures: 3,
    nextAllowedAt: new Date(now.getTime() + 1000),
  });
  for (const source of [sourceA, sourceB]) {
    expect(JSON.stringify([...memory.sourceFailures]).includes(source)).toBe(
      false,
    );
    expect(logs.join("").includes(source)).toBe(false);
  }
});

test("WAL-LOCK-02_CONS-05_backoff_doubles_from_one_second_and_caps_at_15_minutes", async () => {
  const account = (await memory.repository.findAccount("meera"))!;
  const key = `${account.id}:${sourceDigest(sourceA)}`;
  for (let failure = 1; failure <= 14; failure++) {
    expect((await sourceLogin(sourceA)).statusCode).toBe(401);
    const row = memory.sourceFailures.get(key)!;
    expect(row.failures).toBe(failure);
    if (failure < 3) {
      expect(row.nextAllowedAt).toBe(null);
      continue;
    }
    const delay = Math.min(2 ** (failure - 3) * 1000, 900000);
    const deadline = new Date(now.getTime() + delay);
    expect(row.nextAllowedAt).toEqual(deadline);
    now = new Date(deadline.getTime() - 1);
    expect((await sourceLogin(sourceA, passwords.meera)).statusCode).toBe(401);
    expect(memory.sourceFailures.get(key)!.failures).toBe(failure);
    now = deadline;
  }
  expect((await memory.repository.findAccount("meera"))!.lockedUntil).toBe(
    null,
  );
}, 30000);

test("WAL-LOCK-03_CONS-05_success_clears_only_the_successful_source", async () => {
  for (const source of [sourceA, sourceB])
    for (let i = 0; i < 2; i++)
      expect((await sourceLogin(source)).statusCode).toBe(401);
  const account = (await memory.repository.findAccount("meera"))!;
  const other = structuredClone(
    memory.sourceFailures.get(`${account.id}:${sourceDigest(sourceB)}`),
  );
  expect(other!.failures).toBe(2);
  expect((await sourceLogin(sourceA, passwords.meera)).statusCode).toBe(201);
  expect(
    memory.sourceFailures.has(`${account.id}:${sourceDigest(sourceA)}`),
  ).toBe(false);
  expect(
    memory.sourceFailures.get(`${account.id}:${sourceDigest(sourceB)}`),
  ).toEqual(other);
  expect((await sourceLogin(sourceB, passwords.meera)).statusCode).toBe(201);
  expect(memory.sourceFailures.size).toBe(0);
});

test("WAL-LOCK-05_CONS-05_login_and_reauth_share_backoff_and_reauth_clears_only_its_source", async () => {
  const token = await login();
  expect((await sourceLogin(sourceA)).statusCode).toBe(401);
  for (let i = 0; i < 2; i++)
    expect((await sourceReauth(token, sourceA)).statusCode).toBe(401);
  expect((await sourceReauth(token, sourceA, passwords.meera)).statusCode).toBe(
    401,
  );
  expect(
    (await memory.repository.findSession(tokenHash(token)))!.reauthenticatedAt,
  ).toBe(null);
  expect((await sourceReauth(token, sourceB, passwords.meera)).statusCode).toBe(
    204,
  );
  const account = (await memory.repository.findAccount("meera"))!;
  const key = `${account.id}:${sourceDigest(sourceA)}`;
  expect(memory.sourceFailures.get(key)!.failures).toBe(3);
  now = new Date(now.getTime() + 1000);
  expect((await sourceReauth(token, sourceA, passwords.meera)).statusCode).toBe(
    204,
  );
  expect(memory.sourceFailures.has(key)).toBe(false);
  expect((await memory.repository.findAccount("meera"))!.failedAttempts).toBe(
    3,
  );
  expect(
    (await memory.repository.findSession(tokenHash(token)))!.reauthenticatedAt,
  ).toEqual(now);
});

test("WAL-LOCK-06_CONS-05_refusal_bodies_and_real_password_check_paths_are_identical", async () => {
  const token = await login();
  const wrong = await sourceLogin(sourceA);
  expect(wrong.statusCode).toBe(401);
  for (let i = 0; i < 2; i++)
    expect((await sourceLogin(sourceA)).statusCode).toBe(401);
  const check = vi.spyOn(passwordFunctions, "verifyPassword");
  try {
    for (const attempt of [
      () => sourceLogin(sourceA, passwords.meera),
      () => sourceReauth(token, sourceA, passwords.meera),
      () => sourceLogin(sourceB, passwords.meera, "unknown"),
    ]) {
      check.mockClear();
      const response = await attempt();
      expect(response.statusCode).toBe(401);
      expect(response.body).toBe(wrong.body);
      expect(check).toHaveBeenCalledTimes(1);
      // The spy delegates to real scrypt; waiting and unknown paths use the dummy.
      expect(check.mock.calls[0]![1]).not.toBe(hashes.meera);
    }
    for (let i = 0; i < 17; i++)
      expect((await sourceLogin(`198.51.100.${i + 1}`)).statusCode).toBe(401);
    expect((await memory.repository.findAccount("meera"))!.lockedUntil).toEqual(
      new Date(now.getTime() + 900000),
    );
    for (const attempt of [
      () => sourceLogin(sourceB, passwords.meera),
      () => sourceReauth(token, sourceB, passwords.meera),
    ]) {
      check.mockClear();
      const response = await attempt();
      expect(response.statusCode).toBe(401);
      expect(response.body).toBe(wrong.body);
      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0]![1]).not.toBe(hashes.meera);
    }
  } finally {
    check.mockRestore();
  }
}, 30000);

test.each(["login", "reauth", "mixed"] as const)(
  "WAL-LOCK-07_CONS-05_twenty_concurrent_%s_failures_only_lock_the_source",
  async (route) => {
    const token = route === "login" ? undefined : await login();
    const check = vi.spyOn(passwordFunctions, "verifyPassword");
    try {
      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          route === "reauth" || (route === "mixed" && index % 2 === 1)
            ? sourceReauth(token!, sourceA)
            : sourceLogin(sourceA),
        ),
      );
      expect(responses.every((response) => response.statusCode === 401)).toBe(
        true,
      );
      expect(new Set(responses.map((response) => response.body)).size).toBe(1);
      expect(check).toHaveBeenCalledTimes(20);
      expect(
        check.mock.calls.filter(([, hash]) => hash === hashes.meera),
      ).toHaveLength(1);
      expect(
        check.mock.calls.filter(([, hash]) => hash !== hashes.meera),
      ).toHaveLength(19);
      const account = (await memory.repository.findAccount("meera"))!;
      expect(account.failedAttempts).toBe(1);
      expect(account.lockedUntil).toBe(null);
      expect(
        memory.sourceFailures.get(`${account.id}:${sourceDigest(sourceA)}`),
      ).toEqual({
        accountId: account.id,
        sourceHash: sourceDigest(sourceA),
        failures: 20,
        nextAllowedAt: new Date(now.getTime() + 900000),
      });
      expect((await sourceLogin(sourceB, passwords.meera)).statusCode).toBe(
        201,
      );
    } finally {
      check.mockRestore();
    }
  },
  30000,
);

test.each(["login", "reauth"] as const)(
  "WAL-LOCK-13_CONS-05_inflight_%s_refusal_awaits_a_real_dummy_password_check",
  async (route) => {
    const check = vi.spyOn(passwordFunctions, "verifyPassword");
    const completedAtResponse: unknown[] = [];
    app.addHook("onSend", (request, _reply, payload, done) => {
      if (request.ip === sourceA) {
        const candidate = (request.body as { password: string }).password;
        const index = check.mock.calls.findIndex(
          ([value]) => value === candidate,
        );
        completedAtResponse.push(check.mock.settledResults[index]);
      }
      done(null, payload);
    });
    try {
      const token = route === "reauth" ? await login() : undefined;
      check.mockClear();
      const responses = await Promise.all(
        Array.from({ length: 2 }, (_, index) =>
          route === "reauth"
            ? sourceReauth(token!, sourceA, `wrong-${index}`)
            : sourceLogin(sourceA, `wrong-${index}`),
        ),
      );
      for (const response of responses) {
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ error: "AUTHENTICATION_FAILED" });
      }
      expect(check).toHaveBeenCalledTimes(2);
      expect(
        check.mock.calls.filter(([, hash]) => hash === hashes.meera),
      ).toHaveLength(1);
      expect(
        check.mock.calls.filter(([, hash]) => hash !== hashes.meera),
      ).toHaveLength(1);
      expect(completedAtResponse).toEqual([
        { type: "fulfilled", value: false },
        { type: "fulfilled", value: false },
      ]);
      const account = (await memory.repository.findAccount("meera"))!;
      expect(account.failedAttempts).toBe(1);
      expect(account.lockedUntil).toBe(null);
      expect(
        memory.sourceFailures.get(`${account.id}:${sourceDigest(sourceA)}`)!
          .failures,
      ).toBe(2);
    } finally {
      check.mockRestore();
    }
  },
);

test("WAL-HMAC-01 PRIV-01 source rows store HMAC rather than a plain IP digest", async () => {
  const ip = "203.0.113.7";
  expect((await sourceLogin(ip)).statusCode).toBe(401);
  expect(memory.sourceFailures.size).toBe(1);
  const row = [...memory.sourceFailures.values()][0]!;
  expect(row.sourceHash).toBe(
    createHmac("sha256", sourceKey).update(ip).digest("hex"),
  );
  expect(row.sourceHash).not.toBe(
    createHash("sha256").update(ip).digest("hex"),
  );
  const stored = JSON.stringify([...memory.sourceFailures]);
  expect(stored).not.toContain(ip);
  expect(stored).not.toContain(sourceKey);
  expect(logs.join("")).not.toContain(ip);
  expect(logs.join("")).not.toContain(sourceKey);
});

test("WAL-HMAC-05 PRIV-01 reauth stores the keyed source hash", async () => {
  const token = await login();
  const ip = "203.0.113.7";
  const logStart = logs.length;
  const response = await app.inject({
    method: "POST",
    url: "/v1/sessions/reauth",
    remoteAddress: ip,
    headers: auth(token),
    payload: { password: "TEST_PRIVATE_WRONG_REAUTH_PASSWORD" },
  });
  expect(response.statusCode).toBe(401);
  expect(memory.sourceFailures.size).toBe(1);
  const row = [...memory.sourceFailures.values()][0]!;
  expect(row.sourceHash).toBe(
    createHmac("sha256", sourceKey).update(ip).digest("hex"),
  );
  expect(row.sourceHash).not.toBe(
    createHash("sha256").update(ip).digest("hex"),
  );
  const requestLogs = logs.slice(logStart).join("");
  expect(requestLogs.length).toBeGreaterThan(0);
  expect(requestLogs).not.toContain(ip);
  expect(requestLogs).not.toContain(sourceKey);
});

test("WAL-HMAC-02 PRIV-01 distinct app keys isolate hashes for the same source", async () => {
  const ip = "203.0.113.7";
  const otherKey = sourceKey + "_SECOND";
  const other = buildWalletAuthApp({
    repository: memory.repository,
    sourceKey: otherKey,
    now: () => now,
    logStream: new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
  });
  try {
    expect((await sourceLogin(ip)).statusCode).toBe(401);
    const response = await other.inject({
      method: "POST",
      url: "/v1/sessions",
      remoteAddress: ip,
      payload: { profileId: "meera", password: "wrong" },
    });
    expect(response.statusCode).toBe(401);
    const hashes = [...memory.sourceFailures.values()].map(
      (row) => row.sourceHash,
    );
    expect(hashes).toEqual([
      createHmac("sha256", sourceKey).update(ip).digest("hex"),
      createHmac("sha256", otherKey).update(ip).digest("hex"),
    ]);
    expect(new Set(hashes).size).toBe(2);
  } finally {
    await other.close();
  }
});

test.each([undefined, "", "x".repeat(31)])(
  "WAL-HMAC-03 PRIV-01 missing or short source key fails config (%s)",
  (value) => {
    expect(() => loadSourceKey({ SVAGRANT_WALLET_SOURCE_KEY: value })).toThrow(
      "Invalid wallet-auth source configuration",
    );
    const valid = "x".repeat(32);
    expect(loadSourceKey({ SVAGRANT_WALLET_SOURCE_KEY: valid })).toBe(valid);
  },
);

test("WAL-LOCK-08_CONS-05_source_is_account_bound_and_proxy_headers_cannot_bypass_wait", async () => {
  for (let i = 0; i < 3; i++)
    expect((await sourceLogin(sourceA)).statusCode).toBe(401);
  const spoofed = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    remoteAddress: sourceA,
    headers: { "x-forwarded-for": sourceB },
    payload: { profileId: "meera", password: passwords.meera },
  });
  expect(spoofed.statusCode).toBe(401);
  expect((await sourceLogin(sourceA, passwords.tara, "tara")).statusCode).toBe(
    201,
  );
  const meera = (await memory.repository.findAccount("meera"))!;
  expect(
    memory.sourceFailures.get(`${meera.id}:${sourceDigest(sourceA)}`)!.failures,
  ).toBe(3);
});

test("CONS-05: wrong reauthentication password never stamps a session", async () => {
  const token = await login();
  const response = await app.inject({
    method: "POST",
    url: "/v1/sessions/reauth",
    headers: auth(token),
    payload: { password: passwords.tara },
  });
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: "AUTHENTICATION_FAILED" });
  expect(
    (await memory.repository.findSession(tokenHash(token)))!.reauthenticatedAt,
  ).toBe(null);
  expect((await approve(token, (await approval("meera")).id)).statusCode).toBe(
    403,
  );
});

test("CONS-05: login reauth and approval logs contain no password token or Bearer", async () => {
  const token = await login("tara");
  await reauth(token, "tara");
  expect((await approve(token, (await approval()).id)).statusCode).toBe(201);
  const text = logs.join("");
  expect(text.length > 0).toBe(true);
  for (const secret of [passwords.meera, passwords.tara, token, "Bearer"])
    expect(text.includes(secret)).toBe(false);
  for (const session of memory.sessions.values())
    expect(JSON.stringify(session).includes(token)).toBe(false);
});

test("CONS-05: strict schemas and body limits refuse authority injection and oversized requests", async () => {
  const injected = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: {
      profileId: "meera",
      password: passwords.meera,
      accountId: "tara",
    },
  });
  expect(injected.statusCode).toBe(400);
  const oversized = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: { profileId: "meera", password: "x".repeat(2000) },
  });
  expect(oversized.statusCode).toBe(413);
  expect(oversized.headers["access-control-allow-origin"]).toBeUndefined();
});

test("CONS-05: storage exceptions and invalid clocks return generic errors without secrets", async () => {
  const marker = "TEST_PRIVATE_STORAGE_ERROR_72C9";
  memory.repository.findAccount = () => Promise.reject(new Error(marker));
  const response = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: { profileId: "meera", password: passwords.meera },
  });
  expect(response.statusCode).toBe(500);
  expect(response.json()).toEqual({ error: "INTERNAL_ERROR" });
  expect(logs.join("").includes(marker)).toBe(false);
  now = new Date(NaN);
  const invalidClock = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: { profileId: "meera", password: passwords.meera },
  });
  expect(invalidClock.statusCode).toBe(500);
  expect(invalidClock.json()).toEqual({ error: "INTERNAL_ERROR" });
});

test("CONS-05: seed refuses duplicate and non-demo profiles; request creation needs a known subject", async () => {
  await expect(
    seedAccount(memory.repository, "unknown", "password"),
  ).rejects.toThrow("Unsupported demo profile");
  await expect(
    seedAccount(memory.repository, "meera", "replacement-password"),
  ).rejects.toThrow("Demo account already exists");
  expect(
    (await memory.repository.findAccount("meera"))!.passwordHash ===
      hashes.meera,
  ).toBe(true);
  await expect(approval("unknown")).rejects.toThrow("Unknown approval subject");
  await expect(
    createApprovalRequest(memory.repository, {
      subjectProfileId: "meera",
      requestRef: "",
      expiresAt: now,
    }),
  ).rejects.toThrow("Invalid approval request");
  const fresh = memoryRepository();
  const account = await seedAccount(fresh.repository, "tara", passwords.tara);
  expect(account.profileId).toBe("tara");
  expect(account.passwordHash.includes(passwords.tara)).toBe(false);
});

test("H3-LIMITS reauth has its own limit of 10 a minute, apart from sign-in", async () => {
  const limited = buildWalletAuthApp({
    repository: memory.repository,
    sourceKey,
    now: () => now,
  });
  const send = (url: string, payload: object) =>
    limited.inject({ method: "POST", url, payload });
  const signIn = () =>
    send("/v1/sessions", { profileId: "nobody", password: "x" });
  const again = () => send("/v1/sessions/reauth", { password: "x" });
  // A reload signs a practice copy in again, so this is not the desk's 5.
  for (let i = 0; i < 10; i++) expect((await signIn()).statusCode).toBe(401);
  expect((await signIn()).statusCode).toBe(429);
  for (let i = 0; i < 10; i++) expect((await again()).statusCode).toBe(401);
  expect((await again()).statusCode).toBe(429);
  await limited.close();
});
