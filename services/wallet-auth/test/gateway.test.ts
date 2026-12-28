import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";

import {
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  type CryptoKey,
} from "jose";
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";

import { buildWalletAuthApp, type GatewayConfig } from "../src/app.js";
import { loadGatewayConfig } from "../src/config.js";
import { hashPassword } from "../src/passwords.js";
import { memoryRepository } from "./memory-repository.js";

const passwords = {
  meera: "TEST_PRIVATE_MEERA_PASSWORD_52A0",
  tara: "TEST_PRIVATE_TARA_PASSWORD_83B1",
};
const serviceToken = `sgw_${randomBytes(32).toString("base64url")}`;
const nonce = "TEST_PRIVATE_NONCE_6E1D";

interface Captured {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}
type Handler = (
  request: Captured,
  response: ServerResponse,
  index: number,
) => void;

let hashes: Record<"meera" | "tara", string>;
let memory: ReturnType<typeof memoryRepository>;
let app: ReturnType<typeof buildWalletAuthApp>;
let now: Date;
let logs: string[];
let gateway: Server;
let calls: Captured[];
let handler: Handler;
let gatewayUrl: string;
let publicKey: CryptoKey;
let signingKey: CryptoKey;

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

beforeAll(async () => {
  hashes = {
    meera: await hashPassword(passwords.meera),
    tara: await hashPassword(passwords.tara),
  };
  ({ publicKey, privateKey: signingKey } = await generateKeyPair("ES256", {
    extractable: true,
  }));
});
beforeEach(async () => {
  now = new Date("2026-12-04T00:00:00Z");
  memory = memoryRepository();
  for (const profile of ["meera", "tara"] as const)
    await memory.repository.createAccount(profile, hashes[profile]);
  logs = [];
  calls = [];
  handler = (_request, response) => json(response, 200, {});
  gateway = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const captured = {
        method: request.method ?? "",
        url: request.url ?? "",
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      calls.push(captured);
      handler(captured, response, calls.length - 1);
    });
  });
  await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
  gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  app = build();
});
afterEach(async () => {
  await app.close();
  gateway.closeAllConnections();
  await new Promise((done) => gateway.close(done));
});

function build(overrides: Partial<GatewayConfig> = {}) {
  return buildWalletAuthApp({
    repository: memory.repository,
    sourceKey: "TEST_PRIVATE_GATEWAY_SOURCE_KEY_8D31",
    now: () => now,
    logStream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs.push(chunk.toString());
        callback();
      },
    }),
    gateway: {
      signingKey,
      kid: "test-wallet-auth",
      gatewayUrl,
      serviceToken,
      ...overrides,
    },
  });
}

async function login(profile: "meera" | "tara" = "meera") {
  const response = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    payload: { profileId: profile, password: passwords[profile] },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ token: string }>().token;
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
async function accountOf(profile: "meera" | "tara") {
  return (await memory.repository.findAccount(profile))!.id;
}
const assertion = (token?: string) =>
  app.inject({
    method: "POST",
    url: "/v1/gateway-assertions",
    headers: token ? auth(token) : {},
  });

test("REAUTH-01 CONS-05 assertion carries the reauthentication second", async () => {
  const token = await login();
  await reauth(token);
  const expected = Math.floor(now.getTime() / 1000);
  now = new Date(now.getTime() + 1000);
  const response = await assertion(token);
  expect(response.statusCode).toBe(200);
  const { payload } = await jwtVerify(
    response.json<{ assertion: string }>().assertion,
    publicKey,
    {
      algorithms: ["ES256"],
      issuer: "wallet-auth",
      audience: "svagrant-gateway",
      currentDate: now,
    },
  );
  expect(payload.auth_time).toBe(expected);
});

test.each([300000, 301000])(
  "REAUTH-02 CONS-05 assertion reflects reauth freshness at %i ms",
  async (age) => {
    const token = await login();
    await reauth(token);
    const expected = Math.floor(now.getTime() / 1000);
    now = new Date(now.getTime() + age);
    const response = await assertion(token);
    expect(response.statusCode).toBe(200);
    const { payload } = await jwtVerify(
      response.json<{ assertion: string }>().assertion,
      publicKey,
      {
        algorithms: ["ES256"],
        issuer: "wallet-auth",
        audience: "svagrant-gateway",
        currentDate: now,
      },
    );
    expect(payload.sub).toBe(await accountOf("meera"));
    expect(payload.exp! - payload.iat!).toBe(60);
    if (age === 300000) expect(payload.auth_time).toBe(expected);
    else expect(payload).not.toHaveProperty("auth_time");
  },
);

test("CONS-04: the assertion verifies with the public key and has exactly the contract claims", async () => {
  const token = await login();
  const response = await assertion(token);
  expect(response.statusCode).toBe(200);
  const body = response.json<{ assertion: string }>();
  expect(Object.keys(body)).toEqual(["assertion"]);
  const { payload } = await jwtVerify(body.assertion, publicKey, {
    algorithms: ["ES256"],
    issuer: "wallet-auth",
    audience: "svagrant-gateway",
    currentDate: now,
  });
  expect(Object.keys(payload).sort()).toEqual(
    ["aud", "exp", "iat", "iss", "jti", "sub"].sort(),
  );
  expect(payload.sub).toBe(await accountOf("meera"));
  expect(payload.exp! - payload.iat!).toBe(60);
  expect(payload.iat).toBe(Math.floor(now.getTime() / 1000));
  expect(payload.jti).toMatch(/^[0-9a-f-]{36}$/);
  expect(decodeProtectedHeader(body.assertion)).toMatchObject({
    alg: "ES256",
    kid: "test-wallet-auth",
  });
  const second = (await assertion(token)).json<{ assertion: string }>();
  const other = await jwtVerify(second.assertion, publicKey, {
    currentDate: now,
  });
  expect(other.payload.jti).not.toBe(payload.jti);
});

test("CONS-04: assertion needs an active session and binds each profile to its own subject", async () => {
  expect((await assertion()).statusCode).toBe(401);
  expect((await assertion("A".repeat(43))).statusCode).toBe(401);
  const meera = await login("meera");
  const tara = await login("tara");
  const subjects = [];
  for (const token of [meera, tara]) {
    const body = (await assertion(token)).json<{ assertion: string }>();
    subjects.push(
      (await jwtVerify(body.assertion, publicKey, { currentDate: now })).payload
        .sub,
    );
  }
  expect(subjects).toEqual([await accountOf("meera"), await accountOf("tara")]);
  expect(subjects[0]).not.toBe(subjects[1]);
  const response = await app.inject({
    method: "DELETE",
    url: "/v1/sessions/current",
    headers: auth(meera),
  });
  expect(response.statusCode).toBe(204);
  const revoked = await assertion(meera);
  expect(revoked.statusCode).toBe(401);
  expect(revoked.json()).toEqual({
    error: { code: "SESSION_INVALID", message: "Session invalid" },
  });
  now = new Date(now.getTime() + 31 * 60 * 1000);
  expect((await assertion(tara)).statusCode).toBe(401);
});

test("CONS-04: assertion accepts no body fields", async () => {
  const token = await login();
  const response = await app.inject({
    method: "POST",
    url: "/v1/gateway-assertions",
    headers: auth(token),
    payload: { sub: randomUUID() },
  });
  expect(response.statusCode).toBe(400);
});

const pendingItem = () => ({
  request_id: randomUUID(),
  workflow_id: randomUUID(),
  service_id: "demo-hospital",
  purpose: "Hospital booking",
  requested_claims: ["full_name", "date_of_birth"],
  policy_version: "1.0.0",
  verifier_challenge_ref: randomUUID(),
  status: "PENDING",
  expires_at: "2026-12-04T01:00:00Z",
  audience: "demo-hospital",
});

test("CONS-05: pending consents use the session account and the wallet service bearer", async () => {
  const items = [pendingItem()];
  handler = (_request, response) =>
    json(response, 200, { items, next_cursor: null });
  const token = await login();
  const response = await app.inject({
    method: "GET",
    url: "/v1/consents/pending",
    headers: auth(token),
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ items, next_cursor: null });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.method).toBe("GET");
  expect(calls[0]!.url).toBe(
    `/api/v1/wallet/consents/pending?account_ref=${await accountOf("meera")}`,
  );
  expect(calls[0]!.authorization).toBe(`Bearer ${serviceToken}`);
});

test("CONS-05: pending needs a session and ignores or refuses another account", async () => {
  handler = (_request, response) =>
    json(response, 200, { items: [], next_cursor: null });
  expect(
    (await app.inject({ method: "GET", url: "/v1/consents/pending" }))
      .statusCode,
  ).toBe(401);
  expect(calls).toEqual([]);
  const token = await login();
  const taraAccount = await accountOf("tara");
  const queried = await app.inject({
    method: "GET",
    url: `/v1/consents/pending?account_ref=${taraAccount}`,
    headers: auth(token),
  });
  expect(queried.statusCode).toBe(400);
  const withBody = await app.inject({
    method: "GET",
    url: "/v1/consents/pending",
    headers: { ...auth(token), "content-type": "application/json" },
    payload: JSON.stringify({ account_ref: taraAccount }),
  });
  expect(withBody.statusCode).toBeLessThan(500);
  for (const call of calls)
    expect(call.url).toBe(
      `/api/v1/wallet/consents/pending?account_ref=${await accountOf("meera")}`,
    );
  expect(JSON.stringify(calls)).not.toContain(taraAccount);
});

test("CONS-05: gateway 500, redirect and invalid bodies are a fixed 502", async () => {
  const token = await login();
  const upstream = {
    error: { code: "UPSTREAM_ERROR", message: "Upstream request failed" },
  };
  const badBodies: unknown[] = [
    "not an object",
    { items: "no", next_cursor: null },
    { items: [{ request_id: "x" }], next_cursor: null },
    { items: [{ ...pendingItem(), requested_claims: [1] }], next_cursor: null },
    { items: [], next_cursor: 5 },
  ];
  for (const body of badBodies) {
    handler = (_request, response) => json(response, 200, body);
    const response = await app.inject({
      method: "GET",
      url: "/v1/consents/pending",
      headers: auth(token),
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual(upstream);
  }
  handler = (_request, response) => json(response, 500, { detail: "boom" });
  const failed = await app.inject({
    method: "GET",
    url: "/v1/consents/pending",
    headers: auth(token),
  });
  expect(failed.statusCode).toBe(502);
  expect(failed.json()).toEqual(upstream);
  calls.length = 0;
  handler = (_request, response, index) => {
    if (index === 0) {
      response.writeHead(307, { location: "/elsewhere" });
      response.end();
    } else json(response, 200, { items: [], next_cursor: null });
  };
  const redirected = await app.inject({
    method: "GET",
    url: "/v1/consents/pending",
    headers: auth(token),
  });
  expect(redirected.statusCode).toBe(502);
  expect(redirected.json()).toEqual(upstream);
  expect(calls).toHaveLength(1);
  gateway.closeAllConnections();
  await new Promise((done) => gateway.close(done));
  const down = await app.inject({
    method: "GET",
    url: "/v1/consents/pending",
    headers: auth(token),
  });
  expect(down.statusCode).toBe(502);
  expect(down.json()).toEqual(upstream);
});

const decide = (token: string | undefined, requestId: string, body: unknown) =>
  app.inject({
    method: "POST",
    url: `/v1/consents/${requestId}/decision`,
    headers: token ? auth(token) : {},
    payload: body as object,
  });
const decisionResult = (requestId: string) => ({
  request_id: requestId,
  status: "APPROVED",
  challenge_ref: randomUUID(),
  nonce,
  audience: "demo-hospital",
  expires_at: "2026-12-04T00:05:00Z",
});

test("CONS-04: approve without fresh reauthentication is 403 and the gateway gets no call", async () => {
  const token = await login();
  const requestId = randomUUID();
  const body = { decision: "APPROVED", approved_claims: ["full_name"] };
  const never = await decide(token, requestId, body);
  expect(never.statusCode).toBe(403);
  expect(never.json()).toEqual({
    error: { code: "REAUTH_REQUIRED", message: "Reauthentication required" },
  });
  await reauth(token);
  now = new Date(now.getTime() + 5 * 60 * 1000 + 1);
  const stale = await decide(token, requestId, body);
  expect(stale.statusCode).toBe(403);
  expect(calls).toEqual([]);
});

test("CONS-04: approve with reauth sends exactly the contract body with the session account", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, decisionResult(requestId));
  const token = await login();
  await reauth(token);
  const body = { decision: "APPROVED", approved_claims: ["full_name"] };
  const response = await decide(token, requestId, body);
  expect(response.statusCode).toBe(200);
  const result = response.json<Record<string, unknown>>();
  expect(Object.keys(result).sort()).toEqual(
    [
      "audience",
      "challenge_ref",
      "expires_at",
      "nonce",
      "request_id",
      "status",
    ].sort(),
  );
  expect(result.nonce).toBe(nonce);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.method).toBe("POST");
  expect(calls[0]!.url).toBe(`/api/v1/wallet/consents/${requestId}/decision`);
  expect(calls[0]!.authorization).toBe(`Bearer ${serviceToken}`);
  const sent = JSON.parse(calls[0]!.body) as Record<string, unknown>;
  expect(Object.keys(sent).sort()).toEqual(
    [
      "approved_claims",
      "decision",
      "wallet_account_ref",
      "wallet_event_ref",
    ].sort(),
  );
  expect(sent).toMatchObject({
    wallet_account_ref: await accountOf("meera"),
    decision: "APPROVED",
    approved_claims: ["full_name"],
  });
  expect(sent.wallet_event_ref).toMatch(/^[0-9a-f-]{36}$/);
});

test("CONS-04: each call sends a new wallet_event_ref", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, decisionResult(requestId));
  const token = await login();
  await reauth(token);
  const body = { decision: "APPROVED", approved_claims: ["full_name"] };
  await decide(token, requestId, body);
  await decide(token, requestId, body);
  const refs = calls.map(
    (call) =>
      (JSON.parse(call.body) as { wallet_event_ref: string }).wallet_event_ref,
  );
  expect(refs).toHaveLength(2);
  expect(refs[0]).not.toBe(refs[1]);
});

test("CONS-05: reject needs only a session", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, {
      request_id: requestId,
      status: "REJECTED",
      challenge_ref: null,
      nonce: null,
      audience: null,
      expires_at: null,
    });
  const token = await login();
  const response = await decide(token, requestId, {
    decision: "REJECTED",
    approved_claims: [],
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ status: "REJECTED", nonce: null });
  expect(JSON.parse(calls[0]!.body)).toMatchObject({
    decision: "REJECTED",
    approved_claims: [],
  });
  expect(
    (
      await decide(undefined, requestId, {
        decision: "REJECTED",
        approved_claims: [],
      })
    ).statusCode,
  ).toBe(401);
  expect(calls).toHaveLength(1);
});

test("CONS-05: the account comes only from the session, never the body", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, decisionResult(requestId));
  const meera = await login("meera");
  await reauth(meera);
  const taraAccount = await accountOf("tara");
  const forged = await decide(meera, requestId, {
    decision: "APPROVED",
    approved_claims: ["full_name"],
    wallet_account_ref: taraAccount,
  });
  expect(forged.statusCode).toBe(400);
  expect(calls).toEqual([]);
  expect(
    (
      await decide(meera, requestId, {
        decision: "APPROVED",
        approved_claims: ["full_name"],
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (JSON.parse(calls[0]!.body) as { wallet_account_ref: string })
      .wallet_account_ref,
  ).toBe(await accountOf("meera"));
  expect(calls[0]!.body).not.toContain(taraAccount);
});

test("CONS-05: bad decision bodies and request ids are refused before any gateway call", async () => {
  const token = await login();
  await reauth(token);
  const requestId = randomUUID();
  for (const body of [
    {},
    { decision: "APPROVED" },
    { decision: "MAYBE", approved_claims: [] },
    { decision: "APPROVED", approved_claims: ["Full Name"] },
    { decision: "APPROVED", approved_claims: "full_name" },
    { decision: "APPROVED", approved_claims: ["a"], extra: true },
  ]) {
    expect((await decide(token, requestId, body)).statusCode).toBe(400);
  }
  expect(
    (
      await decide(token, "not-a-uuid", {
        decision: "REJECTED",
        approved_claims: [],
      })
    ).statusCode,
  ).toBe(400);
  expect(calls).toEqual([]);
});

test("CONS-05: gateway 4xx codes pass through with fixed messages and 5xx is a fixed 502", async () => {
  const token = await login();
  await reauth(token);
  const requestId = randomUUID();
  const body = { decision: "APPROVED", approved_claims: ["full_name"] };
  handler = (_request, response) =>
    json(response, 409, {
      error: { code: "CONFLICT", message: "TEST_PRIVATE_GATEWAY_TEXT" },
    });
  const conflict = await decide(token, requestId, body);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toEqual({
    error: { code: "CONFLICT", message: "Request conflict" },
  });
  expect(conflict.body).not.toContain("TEST_PRIVATE_GATEWAY_TEXT");
  handler = (_request, response) =>
    json(response, 403, {
      error: { code: "CONSENT_EXPIRED", message: "Consent expired" },
    });
  const expired = await decide(token, requestId, body);
  expect(expired.statusCode).toBe(403);
  expect(expired.json()).toEqual({
    error: { code: "CONSENT_EXPIRED", message: "Consent expired" },
  });
  const upstream = {
    error: { code: "UPSTREAM_ERROR", message: "Upstream request failed" },
  };
  for (const [status, payload] of [
    [500, { error: { code: "INTERNAL_ERROR", message: "x" } }],
    [401, { error: { code: "UNAUTHENTICATED", message: "x" } }],
    [409, { error: { code: "TEST_PRIVATE_UNKNOWN_CODE", message: "x" } }],
    [409, "garbage"],
  ] as const) {
    handler = (_request, response) => json(response, status, payload);
    const failed = await decide(token, requestId, body);
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual(upstream);
  }
  handler = (_request, response) => json(response, 200, { request_id: 5 });
  expect((await decide(token, requestId, body)).statusCode).toBe(502);
  handler = (_request, response) => {
    response.writeHead(307, { location: "/elsewhere" });
    response.end();
  };
  calls.length = 0;
  expect((await decide(token, requestId, body)).statusCode).toBe(502);
  expect(calls).toHaveLength(1);
});

test("CONS-01: the nonce reaches only the session holder and never the logs", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, decisionResult(requestId));
  const token = await login();
  await reauth(token);
  const response = await decide(token, requestId, {
    decision: "APPROVED",
    approved_claims: ["full_name"],
  });
  expect(response.json<{ nonce: string }>().nonce).toBe(nonce);
  await app.close();
  const text = logs.join("");
  expect(text).not.toContain(nonce);
  expect(text).not.toContain(token);
  expect(text).not.toContain(serviceToken);
  app = build();
});

const requestFields = {
  request_uri:
    "http://hospital.svagrant.localhost/oid4vp/requests/TEST_PRIVATE_REQUEST_ID",
  openid4vp_uri:
    "openid4vp://?client_id=demo-hospital&request_uri=TEST_PRIVATE_LINK",
  state: "TEST_PRIVATE_STATE_" + "s".repeat(24),
};
const approve = { decision: "APPROVED", approved_claims: ["full_name"] };

test("PRIV-U3_wallet_auth_passthrough: the request fields reach the wallet on approve and never the logs", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, { ...decisionResult(requestId), ...requestFields });
  const token = await login();
  await reauth(token);
  const response = await decide(token, requestId, {
    ...approve,
    cross_device: true,
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ ...requestFields, nonce });
  expect(JSON.parse(calls[0]!.body)).toMatchObject({ cross_device: true });
  await app.close();
  const text = logs.join("");
  for (const value of Object.values(requestFields))
    expect(text).not.toContain(value);
  app = build();
});

test("VC-08_U3_default_unchanged: no flag is forwarded and the reply has no request fields", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, decisionResult(requestId));
  const token = await login();
  await reauth(token);
  for (const body of [approve, { ...approve, cross_device: false }]) {
    const response = await decide(token, requestId, body);
    expect(response.statusCode).toBe(200);
    expect(Object.keys(response.json<object>())).not.toContain("state");
    expect(Object.keys(response.json<object>())).not.toContain("request_uri");
  }
  for (const call of calls)
    expect(Object.keys(JSON.parse(call.body) as object)).not.toContain(
      "cross_device",
    );
});

test("PRIV-U3_wallet_auth_passthrough: a reject carries none of the request fields", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, {
      request_id: requestId,
      status: "REJECTED",
      challenge_ref: null,
      nonce: null,
      audience: null,
      expires_at: null,
    });
  const token = await login();
  const response = await decide(token, requestId, {
    decision: "REJECTED",
    approved_claims: [],
    cross_device: true,
  });
  expect(response.statusCode).toBe(200);
  const keys = Object.keys(response.json<object>());
  for (const name of ["request_uri", "openid4vp_uri", "state"])
    expect(keys).not.toContain(name);
});

test("PRIV-U3_wallet_auth_passthrough: a partial or malformed set from the gateway is an upstream fault", async () => {
  const requestId = randomUUID();
  const token = await login();
  await reauth(token);
  for (const extra of [
    { state: requestFields.state },
    { request_uri: requestFields.request_uri, state: requestFields.state },
    { ...requestFields, state: 5 },
  ]) {
    handler = (_request, response) =>
      json(response, 200, { ...decisionResult(requestId), ...extra });
    const response = await decide(token, requestId, {
      ...approve,
      cross_device: true,
    });
    expect(response.statusCode).toBe(502);
    expect(response.body).not.toContain(requestFields.state);
  }
});

test("CONS-05_U3_cross_device_must_be_a_boolean", async () => {
  const token = await login();
  await reauth(token);
  const response = await decide(token, randomUUID(), {
    ...approve,
    cross_device: "yes",
  });
  expect(response.statusCode).toBe(400);
  expect(calls).toEqual([]);
});

async function writeKey(content: unknown) {
  const directory = await mkdtemp(resolve("../../.scratch/MVP-5-wallet-keys-"));
  const path = join(directory, "key.json");
  await writeFile(path, JSON.stringify(content));
  return path;
}
function env(path: string | undefined, over: Record<string, string> = {}) {
  return {
    SVAGRANT_WALLET_AUTH_SIGNING_JWK_FILE: path,
    SVAGRANT_WALLET_SERVICE_TOKEN: serviceToken,
    SVAGRANT_WALLET_GATEWAY_URL: "http://127.0.0.1:8000",
    ...over,
  };
}

test("CONS-04: startup loads a P-256 private key and fails closed otherwise", async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = { ...(await exportJWK(pair.privateKey)), kid: "k1" };
  const config = await loadGatewayConfig(env(await writeKey(privateJwk)));
  expect(config.kid).toBe("k1");
  expect(config.gatewayUrl).toBe("http://127.0.0.1:8000/");
  const publicOnly = await exportJWK(pair.publicKey);
  const other = await generateKeyPair("ES384", { extractable: true });
  const rejected = [
    env(undefined),
    env(join("no", "such", "file.json")),
    env(await writeKey(publicOnly)),
    env(await writeKey(await exportJWK(other.privateKey))),
    env(await writeKey("not a jwk")),
    env(await writeKey(privateJwk), { SVAGRANT_WALLET_SERVICE_TOKEN: "" }),
    env(await writeKey(privateJwk), { SVAGRANT_WALLET_SERVICE_TOKEN: "sgs_x" }),
    env(await writeKey(privateJwk), { SVAGRANT_WALLET_GATEWAY_URL: "" }),
    env(await writeKey(privateJwk), {
      SVAGRANT_WALLET_GATEWAY_URL: "file:///etc/passwd",
    }),
    env(await writeKey(privateJwk), {
      SVAGRANT_WALLET_GATEWAY_URL: "http://user:pw@127.0.0.1:8000",
    }),
  ];
  for (const candidate of rejected)
    await expect(loadGatewayConfig(candidate)).rejects.toThrow(
      "Invalid wallet-auth gateway configuration",
    );
});

const reissue = (token: string | undefined, requestId: string, body?: object) =>
  app.inject({
    method: "POST",
    url: `/v1/consents/${requestId}/challenge`,
    headers: token ? auth(token) : {},
    ...(body ? { payload: body } : {}),
  });

test("ISSUE-011 CONS-01: a reissue sends the session account and returns the nonce", async () => {
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 200, decisionResult(requestId));
  const token = await login();
  await reauth(token);
  const response = await reissue(token, requestId);
  expect(response.statusCode).toBe(200);
  expect(response.json<{ nonce: string }>().nonce).toBe(nonce);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.method).toBe("POST");
  expect(calls[0]!.url).toBe(`/api/v1/wallet/consents/${requestId}/challenge`);
  expect(calls[0]!.authorization).toBe(`Bearer ${serviceToken}`);
  expect(JSON.parse(calls[0]!.body)).toEqual({
    wallet_account_ref: await accountOf("meera"),
  });
  expect((await reissue(token, requestId, {})).statusCode).toBe(200);
  expect(
    (await reissue(token, requestId, { cross_device: true })).statusCode,
  ).toBe(200);
  expect(JSON.parse(calls[2]!.body)).toEqual({
    wallet_account_ref: await accountOf("meera"),
    cross_device: true,
  });
  await app.close();
  expect(logs.join("")).not.toContain(nonce);
  app = build();
});

test("ISSUE-011 AUTH: a reissue needs a session and a fresh reauthentication", async () => {
  const requestId = randomUUID();
  const none = await reissue(undefined, requestId);
  expect(none.statusCode).toBe(401);
  expect(none.json()).toEqual({
    error: { code: "SESSION_INVALID", message: "Session invalid" },
  });
  const token = await login();
  const never = await reissue(token, requestId);
  expect(never.statusCode).toBe(403);
  expect(never.json()).toEqual({
    error: { code: "REAUTH_REQUIRED", message: "Reauthentication required" },
  });
  await reauth(token);
  now = new Date(now.getTime() + 5 * 60 * 1000 + 1);
  expect((await reissue(token, requestId)).statusCode).toBe(403);
  expect(calls).toEqual([]);
});

test("ISSUE-011 CONS-05: a reissue body cannot name an account or anything else", async () => {
  const token = await login();
  await reauth(token);
  const requestId = randomUUID();
  for (const body of [
    { wallet_account_ref: await accountOf("tara") },
    { cross_device: "true" },
    { nonce },
  ])
    expect((await reissue(token, requestId, body)).statusCode).toBe(400);
  expect((await reissue(token, "not-a-uuid")).statusCode).toBe(400);
  expect(calls).toEqual([]);
});

test("ISSUE-011 CONS-05: a refused reissue passes through and a failure is 502", async () => {
  const token = await login();
  await reauth(token);
  const requestId = randomUUID();
  handler = (_request, response) =>
    json(response, 409, {
      error: { code: "CONFLICT", message: "TEST_PRIVATE_GATEWAY_TEXT" },
    });
  const conflict = await reissue(token, requestId);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toEqual({
    error: { code: "CONFLICT", message: "Request conflict" },
  });
  handler = (_request, response) => json(response, 500, {});
  const failed = await reissue(token, requestId);
  expect(failed.statusCode).toBe(502);
  expect(failed.json()).toEqual({
    error: { code: "UPSTREAM_ERROR", message: "Upstream request failed" },
  });
  handler = (_request, response) =>
    json(response, 200, decisionResult(randomUUID()));
  expect((await reissue(token, requestId)).statusCode).toBe(502);
});
