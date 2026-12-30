import { renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import { ES256 } from "@owf/crypto";
import {
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  SignJWT,
  type JWK,
} from "jose";
import { afterEach, beforeAll, expect, test, vi } from "vitest";

import { buildIssuerApp } from "../src/app.js";
import { StatusStore } from "../src/status.js";

// Passes through to the real rename unless a test makes it fail.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, renameSync: vi.fn(real.renameSync) };
});

const scratch = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.scratch",
);
beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
});
const issuer = "https://issuer.synthetic.test";
const now = new Date("2026-12-04T00:00:00Z");
const secret = "U2-admin-secret-" + "x".repeat(32);
const apps: Awaited<ReturnType<typeof buildIssuerApp>>[] = [];
type App = Awaited<ReturnType<typeof buildIssuerApp>>;

async function appAt(
  options: { statusFile?: string; adminSecret?: string; keys?: string } = {},
) {
  const app = await buildIssuerApp({
    keyDirectory: options.keys ?? (await mkdtemp(join(scratch, "U2-ISSUER-"))),
    issuer,
    offerSecret: secret,
    clock: () => now,
    profilesFile: fileURLToPath(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
    ),
    ...(options.statusFile ? { statusFile: options.statusFile } : {}),
    ...(options.adminSecret ? { adminSecret: options.adminSecret } : {}),
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function issue(app: App): Promise<number> {
  const holder = await ES256.generateKeyPair();
  const offer = await app.inject({
    method: "POST",
    url: "/offers",
    headers: { authorization: `Bearer ${secret}` },
    payload: { profile_id: "meera", holder_ref: "a".repeat(64) },
  });
  expect(offer.statusCode).toBe(201);
  const token = await app.inject({
    method: "POST",
    url: "/token",
    payload: {
      grant_type: "urn:ietf:params:oauth:grant-type:pre-authorized_code",
      "pre-authorized_code": offer.json<{ pre_authorized_code: string }>()
        .pre_authorized_code,
    },
  });
  expect(token.statusCode).toBe(200);
  const grant = token.json<{ access_token: string; c_nonce: string }>();
  const jwt = await new SignJWT({
    aud: issuer,
    nonce: grant.c_nonce,
    iat: Math.floor(now.getTime() / 1000),
  })
    .setProtectedHeader({
      typ: "openid4vci-proof+jwt",
      alg: "ES256",
      jwk: holder.publicKey,
    })
    .sign(await importJWK(holder.privateKey, "ES256"));
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: { authorization: `Bearer ${grant.access_token}` },
    payload: { proof: { proof_type: "jwt", jwt } },
  });
  expect(response.statusCode).toBe(200);
  const payload = decodeJwt(
    response.json<{ credential: string }>().credential.split("~")[0]!,
  ) as { status: { status_list: { idx: number; uri: string } } };
  expect(payload.status.status_list.uri).toBe(`${issuer}/status-lists/1`);
  return payload.status.status_list.idx;
}

async function entries(app: App): Promise<number[]> {
  const response = await app.inject({
    method: "GET",
    url: "/status-lists/1",
  });
  expect(response.statusCode).toBe(200);
  const jwks = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  const key = jwks.json<{ keys: JWK[] }>().keys[0]!;
  const { payload } = await jwtVerify(
    response.body,
    await importJWK(key, "ES256"),
    { typ: "statuslist+jwt", algorithms: ["ES256"], currentDate: now },
  );
  expect(payload.sub).toBe(`${issuer}/status-lists/1`);
  const list = payload.status_list as { bits: number; lst: string };
  expect(list.bits).toBe(2);
  const bytes = inflateSync(Buffer.from(list.lst, "base64url"));
  const out: number[] = [];
  for (let index = 0; index < bytes.length * 4; index += 1)
    out.push((bytes[index >> 2]! >> ((index & 3) * 2)) & 3);
  return out;
}

function setStatus(app: App, idx: number, status: string, token = secret) {
  return app.inject({
    method: "POST",
    url: `/admin/credentials/${idx}/status`,
    headers: { authorization: `Bearer ${token}` },
    payload: { status },
  });
}

test("U2: the served list verifies against the issuer JWKS and matches issued indices", async () => {
  const app = await appAt();
  const first = await issue(app);
  const second = await issue(app);
  expect([first, second]).toEqual([0, 1]);
  const response = await app.inject({ method: "GET", url: "/status-lists/1" });
  const header = decodeProtectedHeader(response.body);
  expect(header).toMatchObject({ typ: "statuslist+jwt", alg: "ES256" });
  expect((await entries(app)).slice(0, 2)).toEqual([0, 0]);
});

test("U2: an admin status change shows in the next list and the old token keeps the old state", async () => {
  const app = await appAt({ adminSecret: secret });
  await issue(app);
  await issue(app);
  const before = await app.inject({ method: "GET", url: "/status-lists/1" });
  expect((await setStatus(app, 1, "suspended")).statusCode).toBe(200);
  expect((await entries(app)).slice(0, 2)).toEqual([0, 2]);
  const lst = (decodeJwt(before.body).status_list as { lst: string }).lst;
  expect(inflateSync(Buffer.from(lst, "base64url"))[0]).toBe(0);
  expect((await setStatus(app, 1, "valid")).statusCode).toBe(200);
  expect((await setStatus(app, 0, "revoked")).statusCode).toBe(200);
  expect((await entries(app)).slice(0, 2)).toEqual([1, 0]);
});

test("U2: revoked is final and cannot return to valid or suspended", async () => {
  const app = await appAt({ adminSecret: secret });
  await issue(app);
  expect((await setStatus(app, 0, "revoked")).statusCode).toBe(200);
  expect((await setStatus(app, 0, "valid")).statusCode).toBe(409);
  expect((await setStatus(app, 0, "suspended")).statusCode).toBe(409);
  expect((await entries(app))[0]).toBe(1);
});

test("U2: the admin route rejects missing and wrong secrets and unknown indices", async () => {
  const app = await appAt({ adminSecret: secret });
  await issue(app);
  expect((await setStatus(app, 0, "revoked", "wrong")).statusCode).toBe(401);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/admin/credentials/0/status",
        payload: { status: "revoked" },
      })
    ).statusCode,
  ).toBe(401);
  expect((await setStatus(app, 99, "revoked")).statusCode).toBe(404);
  expect((await setStatus(app, 0, "gone")).statusCode).toBe(400);
  expect((await entries(app))[0]).toBe(0);
});

test("U2: without a configured secret the admin route does not exist", async () => {
  const app = await appAt();
  await issue(app);
  const response = await setStatus(app, 0, "revoked", secret);
  expect(response.statusCode).toBe(404);
  expect((await entries(app))[0]).toBe(0);
});

test("U2: a too-short admin secret refuses to start", async () => {
  await expect(appAt({ adminSecret: "short" })).rejects.toThrow(
    "Invalid issuer admin secret",
  );
});

test("U2: a restart keeps the index counter and a revocation", async () => {
  const dir = await mkdtemp(join(scratch, "U2-STATE-"));
  const statusFile = join(dir, "status.json");
  const keys = join(dir, "keys");
  const first = await appAt({ statusFile, adminSecret: secret, keys });
  await issue(first);
  await issue(first);
  expect((await setStatus(first, 0, "revoked")).statusCode).toBe(200);
  await first.close();
  const second = await appAt({ statusFile, adminSecret: secret, keys });
  expect(await issue(second)).toBe(2);
  expect((await entries(second)).slice(0, 3)).toEqual([1, 0, 0]);
});

test.each(["not json", "{}", '{"version":1,"entries":[0,3]}', "[1]"])(
  "U2: an unreadable or malformed status file refuses to start (%s)",
  async (text) => {
    const dir = await mkdtemp(join(scratch, "U2-BAD-"));
    const statusFile = join(dir, "status.json");
    await writeFile(statusFile, text);
    await expect(appAt({ statusFile })).rejects.toThrow(
      "Issuer status file is malformed",
    );
    expect(await readFile(statusFile, "utf8")).toBe(text);
  },
);

function renameFailure(code: string): () => never {
  return () => {
    throw Object.assign(new Error(code), { code });
  };
}

async function storeAt() {
  const dir = await mkdtemp(join(scratch, "U2-RENAME-"));
  const statusFile = join(dir, "status.json");
  vi.mocked(renameSync).mockReset();
  return { statusFile, store: new StatusStore(statusFile) };
}

test("U2: a status file rename that is briefly blocked is retried", async () => {
  const { statusFile, store } = await storeAt();
  vi.mocked(renameSync)
    .mockImplementationOnce(renameFailure("EPERM"))
    .mockImplementationOnce(renameFailure("EPERM"));
  expect(store.allocate()).toBe(0);
  expect(renameSync).toHaveBeenCalledTimes(3);
  expect(JSON.parse(await readFile(statusFile, "utf8"))).toEqual({
    version: 1,
    entries: [0],
  });
});

test("U2: a rename that stays blocked gives up after bounded attempts and rolls back", async () => {
  const { store } = await storeAt();
  vi.mocked(renameSync).mockImplementation(renameFailure("EPERM"));
  expect(() => store.allocate()).toThrow("EPERM");
  expect(renameSync).toHaveBeenCalledTimes(6);
  expect(store.count).toBe(0);
});

test("U2: a rename error that is not transient is not retried", async () => {
  const { store } = await storeAt();
  vi.mocked(renameSync).mockImplementation(renameFailure("ENOSPC"));
  expect(() => store.allocate()).toThrow("ENOSPC");
  expect(renameSync).toHaveBeenCalledTimes(1);
  expect(store.count).toBe(0);
});

test("H3-LIMITS public issuer routes are limited by address; secret routes are not", async () => {
  const app = await appAt({ adminSecret: secret });
  const read = () => app.inject({ url: "/.well-known/jwks.json" });
  for (let i = 0; i < 60; i++) expect((await read()).statusCode).toBe(200);
  const refused = await read();
  expect(refused.statusCode).toBe(429);
  expect(refused.json()).toEqual({ error: "RATE_LIMITED" });
  expect(refused.headers["retry-after"]).toBe("60");
  const headers = { authorization: `Bearer ${secret}` };
  for (let i = 0; i < 70; i++)
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/offers",
          headers,
          payload: { profile_id: "meera", holder_ref: "a".repeat(64) },
        })
      ).statusCode,
    ).not.toBe(429);
});
