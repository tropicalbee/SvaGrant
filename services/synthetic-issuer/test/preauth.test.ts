import { createHash } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { SignJWT, decodeJwt, exportJWK, generateKeyPair, type JWK } from "jose";
import { afterEach, beforeAll, expect, test } from "vitest";

import { buildIssuerApp } from "../src/app.js";
import { StatusStore } from "../src/status.js";

const scratch = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.scratch",
);
beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
});
const issuer = "https://issuer.synthetic.test";
const instant = new Date("2026-12-04T00:00:00Z");
const secret = "ISS-AUTH-offer-secret-" + "x".repeat(32);
const grantType = "urn:ietf:params:oauth:grant-type:pre-authorized_code";
type App = Awaited<ReturnType<typeof buildIssuerApp>>;
const apps: App[] = [];
// Stands for the value the wallet service derives from one account.
const holderRef = (name: string) =>
  createHash("sha256").update(name).digest("hex");

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function harness(offerSecret: string | null = secret) {
  let current = new Date(instant);
  let logs = "";
  const directory = await mkdtemp(join(scratch, "ISSUER-AUTH-1-"));
  const statusFile = join(directory, "status.json");
  const profilesFile = fileURLToPath(
    new URL("../../../fixtures/identities.test.json", import.meta.url),
  );
  const options = {
    keyDirectory: directory,
    issuer,
    offerSecret: offerSecret ?? undefined,
    statusFile,
    profilesFile,
    clock: () => current,
    // These tests fill the token store past the per-address limit, which has
    // its own tests.
    rateLimit: false,
    logStream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs += chunk.toString();
        callback();
      },
    }),
  };
  const app = await buildIssuerApp(options);
  apps.push(app);
  return {
    app,
    count: () => new StatusStore(statusFile).count,
    advance: (milliseconds: number) => {
      current = new Date(current.getTime() + milliseconds);
    },
    logs: () => logs,
  };
}

function offer(app: App, profile = "meera", token = secret, holder = profile) {
  return app.inject({
    method: "POST",
    url: "/offers",
    headers: { authorization: `Bearer ${token}` },
    payload: { profile_id: profile, holder_ref: holderRef(holder) },
  });
}
async function code(app: App, profile = "meera", holder = profile) {
  const response = await offer(app, profile, secret, holder);
  expect(response.statusCode).toBe(201);
  const result = response.json<{
    pre_authorized_code: string;
    expires_in: number;
  }>();
  expect(Object.keys(result).sort()).toEqual([
    "expires_in",
    "pre_authorized_code",
  ]);
  expect(result.pre_authorized_code).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(result.expires_in).toBe(300);
  return result.pre_authorized_code;
}
function exchange(app: App, value: string, grant = grantType) {
  return app.inject({
    method: "POST",
    url: "/token",
    payload: { grant_type: grant, "pre-authorized_code": value },
  });
}
interface Token {
  access_token: string;
  c_nonce: string;
}
async function token(
  app: App,
  profile = "meera",
  holder = profile,
): Promise<Token> {
  const response = await exchange(app, await code(app, profile, holder));
  expect(response.statusCode).toBe(200);
  const result = response.json<
    Token & {
      token_type: string;
      expires_in: number;
      c_nonce_expires_in: number;
    }
  >();
  expect(Object.keys(result).sort()).toEqual([
    "access_token",
    "c_nonce",
    "c_nonce_expires_in",
    "expires_in",
    "token_type",
  ]);
  expect(result.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(result.c_nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(result.token_type).toBe("Bearer");
  expect(result.expires_in).toBe(300);
  expect(result.c_nonce_expires_in).toBe(300);
  return response.json<Token>();
}
async function proof(nonce: string, fault = "valid") {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const publicKey = await exportJWK(pair.publicKey);
  const headerKey: JWK = { ...publicKey };
  if (fault === "private")
    Object.assign(headerKey, await exportJWK(pair.privateKey));
  if (fault === "curve") headerKey.crv = "P-384";
  if (fault === "missing-coordinate") delete headerKey.y;
  const jwt = new SignJWT({
    aud:
      fault === "aud"
        ? "https://foreign.test"
        : fault === "aud-array"
          ? [issuer]
          : issuer,
    nonce: fault === "nonce" ? "wrong-nonce" : nonce,
    iat:
      Math.floor(instant.getTime() / 1000) +
      (fault === "stale" ? -61 : fault === "future" ? 61 : 0),
  }).setProtectedHeader({
    typ: fault === "typ" ? "JWT" : "openid4vci-proof+jwt",
    alg: fault === "alg" ? "HS256" : "ES256",
    jwk: headerKey,
  });
  const key =
    fault === "signature"
      ? (await generateKeyPair("ES256")).privateKey
      : pair.privateKey;
  const signed = await jwt.sign(
    fault === "alg" ? new TextEncoder().encode("x".repeat(32)) : key,
  );
  return { jwt: signed, publicKey };
}
function credentials(app: App, accessToken: string | undefined, body: unknown) {
  return app.inject({
    method: "POST",
    url: "/credentials",
    ...(accessToken === undefined
      ? {}
      : { headers: { authorization: `Bearer ${accessToken}` } }),
    payload: body as Record<string, unknown>,
  });
}
const body = (jwt: string) => ({ proof: { proof_type: "jwt", jwt } });

test("ISS-AUTH-01_VC-01_happy_path_binds_proof_key_and_allocates_one_index", async () => {
  const h = await harness();
  const issued = await token(h.app);
  const signed = await proof(issued.c_nonce);
  expect(h.count()).toBe(0);
  const response = await credentials(
    h.app,
    issued.access_token,
    body(signed.jwt),
  );
  expect(response.statusCode).toBe(200);
  const payload = decodeJwt(
    response.json<{ credential: string }>().credential.split("~")[0]!,
  );
  expect(payload.cnf).toEqual({ jwk: signed.publicKey });
  expect(payload.status).toEqual({
    status_list: { idx: 0, uri: `${issuer}/status-lists/1` },
  });
  expect(h.count()).toBe(1);
  for (const value of [
    secret,
    issued.access_token,
    issued.c_nonce,
    signed.jwt,
    "TEST_PRIVATE_",
  ])
    expect(h.logs()).not.toContain(value);
});

test("ISS-AUTH-02_AUTH-01_offers_without_configured_secret_are_refused", async () => {
  const h = await harness(null);
  const response = await offer(h.app);
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: "unauthorized" });
  expect(h.count()).toBe(0);
});

test.each([undefined, "wrong-secret"])(
  "ISS-AUTH-03_AUTH-01_offers_refuse_wrong_or_missing_secret_%s",
  async (value) => {
    const h = await harness();
    const response = await h.app.inject({
      method: "POST",
      url: "/offers",
      ...(value === undefined
        ? {}
        : { headers: { authorization: `Bearer ${value}` } }),
      payload: { profile_id: "meera", holder_ref: holderRef("meera") },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "unauthorized" });
  },
);

test("ISS-AUTH-04_AUTH-01_unknown_profile_is_404", async () => {
  const h = await harness();
  const response = await offer(h.app, "unknown");
  expect(response.statusCode).toBe(404);
  expect(response.json()).toEqual({ error: "Unknown profile" });
});

test("ISS-AUTH-05_AUTH-01_short_offer_secret_stops_startup", async () => {
  await expect(harness("short")).rejects.toThrow("Invalid issuer offer secret");
});

test("ISS-AUTH-06_VC-08_code_is_single_use", async () => {
  const h = await harness();
  const value = await code(h.app);
  expect((await exchange(h.app, value)).statusCode).toBe(200);
  const replay = await exchange(h.app, value);
  expect(replay.statusCode).toBe(400);
  expect(replay.json()).toEqual({ error: "invalid_grant" });
});

test("ISS-AUTH-07_AUTH-01_expired_code_is_refused_at_300_seconds", async () => {
  const h = await harness();
  const value = await code(h.app);
  h.advance(300000);
  const response = await exchange(h.app, value);
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "invalid_grant" });
});

test("ISS-AUTH-08_AUTH-01_wrong_grant_type_burns_code", async () => {
  const h = await harness();
  const value = await code(h.app);
  const response = await exchange(h.app, value, "wrong");
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "invalid_grant" });
  expect((await exchange(h.app, value)).json()).toEqual({
    error: "invalid_grant",
  });
});

test.each([undefined, "unknown-token"])(
  "ISS-AUTH-09_AUTH-01_missing_or_unknown_token_allocates_nothing_%s",
  async (value) => {
    const h = await harness();
    const signed = await proof("TEST_PRIVATE_NONCE");
    const response = await credentials(h.app, value, body(signed.jwt));
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "invalid_token" });
    expect(h.count()).toBe(0);
  },
);

test("ISS-AUTH-10_VC-08_access_token_is_single_use", async () => {
  const h = await harness();
  const issued = await token(h.app);
  const signed = await proof(issued.c_nonce);
  expect(
    (await credentials(h.app, issued.access_token, body(signed.jwt)))
      .statusCode,
  ).toBe(200);
  const replay = await credentials(
    h.app,
    issued.access_token,
    body(signed.jwt),
  );
  expect(replay.statusCode).toBe(401);
  expect(replay.json()).toEqual({ error: "invalid_token" });
  expect(h.count()).toBe(1);
});

test("ISS-AUTH-11_AUTH-01_expired_access_token_allocates_nothing", async () => {
  const h = await harness();
  const issued = await token(h.app);
  const signed = await proof(issued.c_nonce);
  h.advance(300000);
  const response = await credentials(
    h.app,
    issued.access_token,
    body(signed.jwt),
  );
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: "invalid_token" });
  expect(h.count()).toBe(0);
});

test.each(["old", "extra", "proof-extra"])(
  "ISS-AUTH-12_VC-11_invalid_body_burns_token_without_allocating_%s",
  async (fault) => {
    const h = await harness();
    const issued = await token(h.app);
    const signed = await proof(issued.c_nonce);
    const payload =
      fault === "old"
        ? { profile_id: "meera", holder_jwk: signed.publicKey }
        : fault === "extra"
          ? { ...body(signed.jwt), extra: true }
          : { proof: { proof_type: "jwt", jwt: signed.jwt, extra: true } };
    const response = await credentials(h.app, issued.access_token, payload);
    expect(response.statusCode).toBe(400);
    expect(h.count()).toBe(0);
    const replay = await credentials(
      h.app,
      issued.access_token,
      body(signed.jwt),
    );
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toEqual({ error: "invalid_token" });
  },
);

test.each([
  "typ",
  "alg",
  "private",
  "curve",
  "missing-coordinate",
  "aud",
  "aud-array",
  "nonce",
  "stale",
  "future",
  "signature",
])(
  "ISS-AUTH-13_VC-12_invalid_proof_allocates_nothing_and_burns_token_%s",
  async (fault) => {
    const h = await harness();
    const issued = await token(h.app);
    const signed = await proof(issued.c_nonce, fault);
    const before = h.count();
    const response = await credentials(
      h.app,
      issued.access_token,
      body(signed.jwt),
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_proof" });
    expect(h.count()).toBe(before);
    expect(
      (
        await credentials(
          h.app,
          issued.access_token,
          body((await proof(issued.c_nonce)).jwt),
        )
      ).json(),
    ).toEqual({ error: "invalid_token" });
  },
);

test("ISS-AUTH-14_AUTH-01_codes_cap_at_1024_and_expiry_releases_capacity", async () => {
  const h = await harness();
  for (let i = 0; i < 1024; i++) await code(h.app, "meera", `holder${i}`);
  const full = await offer(h.app);
  expect(full.statusCode).toBe(429);
  expect(full.json()).toEqual({ error: "too_many_requests" });
  h.advance(300000);
  expect((await offer(h.app)).statusCode).toBe(201);
});

test("ISS-AUTH-15_AUTH-01_tokens_cap_at_1024_and_expiry_releases_capacity", async () => {
  const h = await harness();
  for (let i = 0; i < 1024; i++) await token(h.app, "meera", `holder${i}`);
  const value = await code(h.app);
  const full = await exchange(h.app, value);
  expect(full.statusCode).toBe(429);
  expect(full.json()).toEqual({ error: "too_many_requests" });
  expect((await exchange(h.app, value)).json()).toEqual({
    error: "invalid_grant",
  });
  h.advance(300000);
  expect((await exchange(h.app, await code(h.app))).statusCode).toBe(200);
});

test("ISSUE-060 AUTH-01_one_holder_cannot_fill_the_offer_store", async () => {
  const h = await harness();
  const first = await code(h.app);
  for (let i = 0; i < 1100; i++) await code(h.app);
  expect((await exchange(h.app, first)).json()).toEqual({
    error: "invalid_grant",
  });
  const granted = await token(h.app, "tara");
  const issued = await credentials(
    h.app,
    granted.access_token,
    body((await proof(granted.c_nonce)).jwt),
  );
  expect(issued.statusCode).toBe(200);
});

test("ISSUE-060 VC-08_a_new_code_or_token_replaces_only_the_same_holders_earlier_one", async () => {
  const h = await harness();
  const oldCode = await code(h.app);
  const other = await code(h.app, "tara");
  const newCode = await code(h.app);
  expect((await exchange(h.app, oldCode)).json()).toEqual({
    error: "invalid_grant",
  });
  expect((await exchange(h.app, other)).statusCode).toBe(200);
  const oldToken = (await exchange(h.app, newCode)).json<Token>();
  const newToken = await token(h.app);
  const request = async (grant: Token) =>
    credentials(
      h.app,
      grant.access_token,
      body((await proof(grant.c_nonce)).jwt),
    );
  expect((await request(oldToken)).json()).toEqual({ error: "invalid_token" });
  expect((await request(newToken)).statusCode).toBe(200);
});

test("ISSUE-082 VC-08_two_holders_of_one_profile_interleaved_both_get_a_credential", async () => {
  const h = await harness();
  const codeA = await code(h.app, "meera", "account-a");
  const codeB = await code(h.app, "meera", "account-b");
  const tokenA = await exchange(h.app, codeA);
  const tokenB = await exchange(h.app, codeB);
  expect(tokenA.statusCode).toBe(200);
  expect(tokenB.statusCode).toBe(200);
  for (const grant of [tokenA.json<Token>(), tokenB.json<Token>()]) {
    const response = await credentials(
      h.app,
      grant.access_token,
      body((await proof(grant.c_nonce)).jwt),
    );
    expect(response.statusCode).toBe(200);
    const [jwt, ...disclosures] = response
      .json<{ credential: string }>()
      .credential.split("~");
    const decoded = JSON.stringify([
      decodeJwt(jwt!),
      ...disclosures.map((d) => Buffer.from(d, "base64url").toString()),
    ]);
    expect(decoded).toContain("identity_number");
    for (const holder of ["account-a", "account-b"])
      expect(decoded).not.toContain(holderRef(holder));
  }
  for (const holder of ["account-a", "account-b"])
    expect(h.logs()).not.toContain(holderRef(holder));
});

test.each([
  undefined,
  "",
  "a".repeat(63),
  "a".repeat(65),
  "A".repeat(64),
  "g".repeat(64),
  1,
])(
  "ISSUE-082 VC-11_missing_or_malformed_holder_ref_is_refused_%s",
  async (value) => {
    const h = await harness();
    const response = await h.app.inject({
      method: "POST",
      url: "/offers",
      headers: { authorization: `Bearer ${secret}` },
      payload: {
        profile_id: "meera",
        ...(value === undefined ? {} : { holder_ref: value }),
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain("pre_authorized_code");
  },
);

test("ISS-AUTH-16_AUTH-01_unknown_code_is_invalid_grant", async () => {
  const h = await harness();
  const response = await exchange(h.app, "unknown-code");
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "invalid_grant" });
  expect(h.count()).toBe(0);
});

test.each([
  ["/offers", 256],
  ["/token", 512],
  ["/credentials", 4096],
] as const)("ISS-AUTH-17_VC-11_body_limit_%s", async (url, limit) => {
  const h = await harness();
  const issued = await token(h.app);
  const response = await h.app.inject({
    method: "POST",
    url,
    headers: {
      authorization: `Bearer ${url === "/offers" ? secret : issued.access_token}`,
      "content-type": "application/json",
    },
    payload: JSON.stringify({ excess: "x".repeat(limit) }),
  });
  expect(response.statusCode).toBe(413);
  expect(h.count()).toBe(0);
  if (url === "/credentials")
    expect(
      (
        await credentials(
          h.app,
          issued.access_token,
          body((await proof(issued.c_nonce)).jwt),
        )
      ).json(),
    ).toEqual({ error: "invalid_token" });
});

test("ISS-AUTH-18_VC-11_malformed_json_consumes_access_token", async () => {
  const h = await harness();
  const issued = await token(h.app);
  const response = await h.app.inject({
    method: "POST",
    url: "/credentials",
    headers: {
      authorization: `Bearer ${issued.access_token}`,
      "content-type": "application/json",
    },
    payload: '{"proof":',
  });
  expect(response.statusCode).toBe(400);
  expect(h.count()).toBe(0);
  const retry = await credentials(
    h.app,
    issued.access_token,
    body((await proof(issued.c_nonce)).jwt),
  );
  expect(retry.statusCode).toBe(401);
  expect(retry.json()).toEqual({ error: "invalid_token" });
});

test("ISS-AUTH-19_VC-12_proof_older_than_60_seconds_by_one_millisecond_is_refused", async () => {
  const h = await harness();
  const issued = await token(h.app);
  const signed = await proof(issued.c_nonce);
  h.advance(60001);
  const response = await credentials(
    h.app,
    issued.access_token,
    body(signed.jwt),
  );
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "invalid_proof" });
  expect(h.count()).toBe(0);
});
