import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";

import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";

import { buildWalletAuthApp, tokenHash } from "../src/app.js";
import { createApprovalRequest } from "../src/approvals.js";
import { hashPassword } from "../src/passwords.js";
import * as passwordFunctions from "../src/passwords.js";
import { seedAccount } from "../src/seed.js";
import { memoryRepository } from "./memory-repository.js";

const passwords = {
  meera: "TEST_PRIVATE_MEERA_PASSWORD_52A0",
  tara: "TEST_PRIVATE_TARA_PASSWORD_83B1",
};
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
    now: () => now,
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

test("CONS-05: five failures lock for 15 minutes with generic errors and recovery at boundary", async () => {
  const failures = [];
  for (let i = 0; i < 5; i++) {
    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      payload: { profileId: "meera", password: "wrong" },
    });
    expect(response.statusCode).toBe(401);
    failures.push(response.body);
  }
  expect((await memory.repository.findAccount("meera"))!.failedAttempts).toBe(
    5,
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
});

test.each(["unknown", "locked"] as const)(
  "CONS-05: %s login branch performs one real password check",
  async (branch) => {
    if (branch === "locked") {
      const account = (await memory.repository.findAccount("meera"))!;
      for (let i = 0; i < 5; i++)
        await memory.repository.recordFailure(account.id, now);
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
