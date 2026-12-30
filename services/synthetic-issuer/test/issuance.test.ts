import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { ES256, generateSalt, hasher } from "@owf/crypto";
import { SdJwtInstance } from "@sd-jwt/core";
import { SdJwtVcInstance, type SdJwtVcPayload } from "@sd-jwt/sd-jwt-vc";
import {
  SignJWT,
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  type JWK,
} from "jose";
import { afterEach, beforeAll, expect, test } from "vitest";

import { buildIssuerApp } from "../src/app.js";

const scratch = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.scratch",
);
beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
});
const issuer = "https://issuer.synthetic.test";
const now = new Date("2026-12-04T00:00:00Z");
const offerSecret = "ISS-AUTH-test-offer-" + "x".repeat(32);
const apps: Awaited<ReturnType<typeof buildIssuerApp>>[] = [];
const claimNames = [
  "identity_number",
  "full_name",
  "date_of_birth",
  "residential_address",
  "gender",
  "residency_region",
  "age_over_18",
];
const privateValues = [
  "TEST_PRIVATE_NAME_7F2A",
  "TEST_PRIVATE_NAME_8B3C",
  "TEST_PRIVATE_ADDRESS_9C31",
  "TEST_PRIVATE_ADDRESS_A245",
  "TEST_PRIVATE_REGION_4D17",
  "1964-05-12",
  "1996-09-23",
  '"gender":"F"',
  "TEST_PRIVATE_EXTRA",
  "TEST_PRIVATE_HOLDER_METADATA",
  "TEST_PRIVATE_MALFORMED",
  "TEST_PRIVATE_UNSUPPORTED",
];

async function appAt(clock = now, logStream?: Writable) {
  const app = await buildIssuerApp({
    keyDirectory: await mkdtemp(join(scratch, "P1-ISSUER-ISSUE-")),
    issuer,
    offerSecret,
    clock: () => clock,
    logStream,
    profilesFile: fileURLToPath(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
    ),
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function accessToken(
  app: Awaited<ReturnType<typeof buildIssuerApp>>,
  profileId = "meera",
) {
  const offer = await app.inject({
    method: "POST",
    url: "/offers",
    headers: { authorization: `Bearer ${offerSecret}` },
    payload: { profile_id: profileId, holder_ref: "a".repeat(64) },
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
  return token.json<{ access_token: string; c_nonce: string }>();
}

async function proofBody(
  nonce: string,
  publicKey: JWK,
  privateKey: JWK,
  clock = now,
) {
  const jwt = await new SignJWT({
    aud: issuer,
    nonce,
    iat: Math.floor(clock.getTime() / 1000),
  })
    .setProtectedHeader({
      typ: "openid4vci-proof+jwt",
      alg: "ES256",
      jwk: publicKey,
    })
    .sign(await importJWK(privateKey, "ES256"));
  return { proof: { proof_type: "jwt", jwt } };
}

async function issue(
  app: Awaited<ReturnType<typeof buildIssuerApp>>,
  profileId = "meera",
  clock = now,
) {
  const holder = await ES256.generateKeyPair();
  const submittedKey: JWK = {
    ...holder.publicKey,
    kid: "TEST_PRIVATE_HOLDER_METADATA",
    use: "sig",
    alg: "ES256",
  };
  const token = await accessToken(app, profileId);
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: { authorization: `Bearer ${token.access_token}` },
    payload: await proofBody(
      token.c_nonce,
      submittedKey,
      holder.privateKey,
      clock,
    ),
  });
  expect(response.statusCode).toBe(200);
  return {
    credential: response.json<{ credential: string }>().credential,
    holder: { ...holder, publicKey: submittedKey },
  };
}

async function verifyIssued(
  app: Awaited<ReturnType<typeof buildIssuerApp>>,
  profileId = "meera",
  clock = now,
) {
  const { credential, holder } = await issue(app, profileId, clock);
  const jwks = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  const issuerKey = jwks.json<{ keys: JWK[] }>().keys[0]!;
  const nonce = crypto.randomUUID();
  const audience = "urn:svagrant:issuance-test";
  const holderInstance = new SdJwtVcInstance({
    hasher,
    saltGenerator: generateSalt,
    kbSignAlg: "ES256",
    kbSigner: await ES256.getSigner(holder.privateKey),
  });
  const presentation = await holderInstance.present(credential, undefined, {
    kb: {
      payload: {
        iat: Math.floor(clock.getTime() / 1000),
        aud: audience,
        nonce,
      },
    },
  });
  const verifier = new SdJwtInstance<SdJwtVcPayload>({
    hasher,
    verifier: await ES256.getVerifier(issuerKey),
    kbVerifier: async (data, signature, payload) => {
      if (!payload.cnf?.jwk) return false;
      return (await ES256.getVerifier(payload.cnf.jwk))(data, signature);
    },
  });
  const result = await verifier.verify(presentation, {
    currentDate: Math.floor(clock.getTime() / 1000),
    expectedIssuer: issuer,
    allowedIssuerAlgorithms: ["ES256"],
    allowedKeyBindingAlgorithms: ["ES256"],
    keyBindingNonce: nonce,
    expectedKeyBindingAudience: audience,
  });
  expect(result.kb).toBeDefined();
  return { result, credential, holder, issuerKey };
}

test("U1: synthetic credentials have a public profile and seven hidden identity claims", async () => {
  const app = await appAt();
  const { credential, holder } = await issue(app);
  const token = credential.split("~")[0]!;
  const header = decodeProtectedHeader(token);
  const payload = decodeJwt(token);
  expect(header).toMatchObject({ typ: "dc+sd-jwt", alg: "ES256" });
  expect(header.kid).toEqual(expect.stringMatching(/^dev-/));
  expect(new URL(issuer).hostname).toBe("issuer.synthetic.test");
  expect(payload.iss).toBe(issuer);
  expect(payload.id).toEqual(
    expect.stringMatching(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    ),
  );
  expect(payload.iat).toBe(Math.floor(now.getTime() / 1000));
  expect(payload.exp).toBe(
    Math.floor(now.getTime() / 1000) + 30 * 24 * 60 * 60,
  );
  expect(payload.status).toEqual({
    status_list: { idx: 0, uri: `${issuer}/status-lists/1` },
  });
  expect(payload._sd_alg).toBe("sha-256");
  expect(payload._sd).toHaveLength(7);
  expect(
    Array.isArray(payload._sd) &&
      payload._sd.every((digest: unknown) => typeof digest === "string"),
  ).toBe(true);
  expect(payload.cnf).toEqual({
    jwk: {
      kty: "EC",
      crv: "P-256",
      x: holder.publicKey.x,
      y: holder.publicKey.y,
    },
  });
  const fixtures = JSON.parse(
    await readFile(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, Record<string, unknown>>;
  for (const name of claimNames) {
    expect(Object.hasOwn(payload, name)).toBe(false);
    expect(JSON.stringify(payload)).not.toContain(
      `:${JSON.stringify(fixtures.meera![name])}`,
    );
  }
});

test("U1: repeated issuances allocate distinct ids and status indices", async () => {
  const app = await appAt();
  const holder = await ES256.generateKeyPair();
  const issueSameRequest = async () => {
    const token = await accessToken(app);
    return app.inject({
      method: "POST",
      url: "/credentials",
      headers: { authorization: `Bearer ${token.access_token}` },
      payload: await proofBody(
        token.c_nonce,
        holder.publicKey,
        holder.privateKey,
      ),
    });
  };
  const firstResponse = await issueSameRequest();
  const secondResponse = await issueSameRequest();
  expect(firstResponse.statusCode).toBe(200);
  expect(secondResponse.statusCode).toBe(200);
  const first = decodeJwt(
    firstResponse.json<{ credential: string }>().credential.split("~")[0]!,
  );
  const second = decodeJwt(
    secondResponse.json<{ credential: string }>().credential.split("~")[0]!,
  );
  expect(second.id).not.toBe(first.id);
  expect(first.status).toEqual({
    status_list: { idx: 0, uri: `${issuer}/status-lists/1` },
  });
  expect(second.status).toEqual({
    status_list: { idx: 1, uri: `${issuer}/status-lists/1` },
  });
});

test.each(["meera", "tara"])(
  "VC-01 groundwork: %s credential verifies with published issuer key and bound holder",
  async (profileId) => {
    const app = await appAt();
    const { result, credential, holder, issuerKey } = await verifyIssued(
      app,
      profileId,
    );
    expect(result.header?.kid).toBe(issuerKey.kid);
    expect(result.payload.iss).toBe(issuer);
    expect(result.payload.vct).toBe("demo.identity.v1");
    const binding = result.payload.cnf as { jwk: JWK };
    expect(Object.keys(binding.jwk).sort()).toEqual(["crv", "kty", "x", "y"]);
    expect(result.payload.cnf).toEqual({
      jwk: {
        kty: holder.publicKey.kty,
        crv: holder.publicKey.crv,
        x: holder.publicKey.x,
        y: holder.publicKey.y,
      },
    });
    const fixtures = JSON.parse(
      await readFile(
        new URL("../../../fixtures/identities.test.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, Record<string, unknown>>;
    for (const name of claimNames)
      expect(
        result.payload[name],
        `${name} matches the independent fixture`,
      ).toEqual(fixtures[profileId]![name]);
    expect(result.payload.age_over_18).toBe(true);
    expect(result.payload.exp! - result.payload.iat!).toBe(30 * 24 * 60 * 60);
    const jwt = credential.split("~")[0]!;
    const packed = decodeJwt(jwt);
    const payloadText = JSON.stringify(packed);
    for (const value of privateValues)
      expect(payloadText.includes(value)).toBe(false);
    for (const name of claimNames)
      expect(Object.hasOwn(packed, name)).toBe(false);
    const disclosures = credential
      .split("~")
      .slice(1)
      .filter(Boolean)
      .map(
        (encoded) =>
          JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as [
            string,
            string,
            unknown,
          ],
      );
    expect(disclosures.map((disclosure) => disclosure[1]).sort()).toEqual(
      [...claimNames].sort(),
    );
    expect(disclosures).toHaveLength(7);
  },
);

test.each([
  ["2014-09-22T23:59:59Z", false],
  ["2014-09-23T00:00:00Z", true],
] as const)(
  "VC-01 groundwork: Tara age is computed on UTC birthday boundary %s",
  async (instant, expected) => {
    const clock = new Date(instant);
    const app = await appAt(clock);
    const { result } = await verifyIssued(app, "tara", clock);
    expect(result.payload.age_over_18).toBe(expected);
  },
);

test("VC-01 groundwork: unknown demo profile is refused with a generic 404", async () => {
  const app = await appAt();
  const response = await app.inject({
    method: "POST",
    url: "/offers",
    headers: { authorization: `Bearer ${offerSecret}` },
    payload: { profile_id: "unknown", holder_ref: "a".repeat(64) },
  });
  expect(response.statusCode).toBe(404);
  expect(response.json<{ error: string }>().error).toBe("Unknown profile");
});

test.each(["private", "curve", "missing", "off-curve"])(
  "VC-01 groundwork: rejects %s holder key",
  async (fault) => {
    const app = await appAt();
    const holder = await ES256.generateKeyPair();
    const key =
      fault === "private"
        ? { ...holder.publicKey, d: holder.privateKey.d }
        : { ...holder.publicKey };
    if (fault === "curve") key.crv = "P-384";
    if (fault === "missing") delete key.y;
    if (fault === "off-curve") {
      key.x = "A".repeat(43);
      key.y = "B".repeat(43);
    }
    const token = await accessToken(app);
    const response = await app.inject({
      method: "POST",
      url: "/credentials",
      headers: { authorization: `Bearer ${token.access_token}` },
      payload: await proofBody(token.c_nonce, key, holder.privateKey),
    });
    expect(response.statusCode).toBe(400);
  },
);

test("VC-01 groundwork: rejects extra request fields rather than stripping them", async () => {
  const app = await appAt();
  const holder = await ES256.generateKeyPair();
  const token = await accessToken(app);
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: { authorization: `Bearer ${token.access_token}` },
    payload: {
      ...(await proofBody(token.c_nonce, holder.publicKey, holder.privateKey)),
      unrelated: "TEST_PRIVATE_EXTRA",
    },
  });
  expect(response.statusCode).toBe(400);
});

test("VC-01 groundwork: rejects a request larger than four KB", async () => {
  const app = await appAt();
  const token = await accessToken(app);
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: { authorization: `Bearer ${token.access_token}` },
    payload: { proof: { proof_type: "jwt", jwt: "x".repeat(5000) } },
  });
  expect(response.statusCode).toBe(413);
});

test("VC-01 groundwork: unsupported media type preserves a generic 415", async () => {
  const app = await appAt();
  const token = await accessToken(app);
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: {
      "content-type": "application/xml",
      authorization: `Bearer ${token.access_token}`,
    },
    payload: "TEST_PRIVATE_UNSUPPORTED",
  });
  expect(response.statusCode).toBe(415);
  expect(response.json<{ error: string }>().error).toBe("Invalid request");
});

test("VC-01 groundwork: malformed JSON is a generic 400", async () => {
  const app = await appAt();
  const token = await accessToken(app);
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token.access_token}`,
    },
    payload: '{"secret":"TEST_PRIVATE_MALFORMED"',
  });
  expect(response.statusCode).toBe(400);
  expect(response.json<{ error: string }>().error).toBe("Invalid request");
});

test("PRIV-03 groundwork: issuer logs contain no marker, date of birth or gender", async () => {
  let logs = "";
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logs += chunk.toString();
      callback();
    },
  });
  const app = await appAt(now, logStream);
  await issue(app, "meera");
  await issue(app, "tara");
  const holder = await ES256.generateKeyPair();
  const invalidRequests = [
    { profile_id: "unknown", holder_jwk: holder.publicKey },
    {
      profile_id: "meera",
      holder_jwk: { ...holder.publicKey, d: holder.privateKey.d },
    },
    { profile_id: "meera", holder_jwk: { ...holder.publicKey, crv: "P-384" } },
    {
      profile_id: "meera",
      holder_jwk: { kty: "EC", crv: "P-256", x: holder.publicKey.x },
    },
    {
      profile_id: "meera",
      holder_jwk: {
        kty: "EC",
        crv: "P-256",
        x: "A".repeat(43),
        y: "B".repeat(43),
      },
    },
    {
      profile_id: "meera",
      holder_jwk: holder.publicKey,
      unrelated: "TEST_PRIVATE_EXTRA",
    },
    { profile_id: "x".repeat(5000), holder_jwk: holder.publicKey },
  ];
  const statuses = [404, 400, 400, 400, 400, 400, 413];
  for (const [index, payload] of invalidRequests.entries()) {
    const unknown = payload.profile_id === "unknown";
    const token = unknown ? undefined : await accessToken(app);
    const proof = token
      ? await proofBody(token.c_nonce, payload.holder_jwk, holder.privateKey)
      : undefined;
    const response = await app.inject({
      method: "POST",
      url: unknown ? "/offers" : "/credentials",
      headers: {
        authorization: `Bearer ${unknown ? offerSecret : token!.access_token}`,
      },
      payload: unknown
        ? { profile_id: "unknown", holder_ref: "a".repeat(64) }
        : payload.profile_id.length > 4096
          ? { proof: { proof_type: "jwt", jwt: payload.profile_id } }
          : {
              ...proof,
              ...("unrelated" in payload
                ? { unrelated: payload.unrelated }
                : {}),
            },
    });
    expect(response.statusCode).toBe(statuses[index]);
  }
  const malformedToken = await accessToken(app);
  const malformed = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${malformedToken.access_token}`,
    },
    payload: '{"secret":"TEST_PRIVATE_MALFORMED"',
  });
  expect(malformed.statusCode).toBe(400);
  const unsupportedToken = await accessToken(app);
  const unsupported = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: {
      "content-type": "application/xml",
      authorization: `Bearer ${unsupportedToken.access_token}`,
    },
    payload: "TEST_PRIVATE_UNSUPPORTED",
  });
  expect(unsupported.statusCode).toBe(415);
  await app.close();
  expect(logs.length).toBeGreaterThan(0);
  for (const value of privateValues) expect(logs.includes(value)).toBe(false);
});

const offer = (
  app: Awaited<ReturnType<typeof buildIssuerApp>>,
  payload: object,
  authorization?: string,
) =>
  app.inject({
    method: "POST",
    url: "/offers",
    headers: authorization ? { authorization } : {},
    payload,
  });

test("H3-STOPPED an expired offer gives a normal signed credential whose time has run out", async () => {
  const app = await appAt();
  const offered = await offer(
    app,
    { profile_id: "meera", holder_ref: "a".repeat(64), expired: true },
    `Bearer ${offerSecret}`,
  );
  expect(offered.statusCode).toBe(201);
  const holder = await ES256.generateKeyPair();
  const token = await app.inject({
    method: "POST",
    url: "/token",
    payload: {
      grant_type: "urn:ietf:params:oauth:grant-type:pre-authorized_code",
      "pre-authorized_code": offered.json<{ pre_authorized_code: string }>()
        .pre_authorized_code,
    },
  });
  const { access_token, c_nonce } = token.json<{
    access_token: string;
    c_nonce: string;
  }>();
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: { authorization: `Bearer ${access_token}` },
    payload: await proofBody(c_nonce, holder.publicKey, holder.privateKey),
  });
  expect(response.statusCode).toBe(200);
  const jwt = response.json<{ credential: string }>().credential.split("~")[0]!;
  const payload = decodeJwt(jwt);
  const seconds = now.getTime() / 1000;
  expect(payload.exp).toBe(seconds - 24 * 60 * 60);
  expect(payload.iat).toBe(payload.exp! - 30 * 24 * 60 * 60);
  // Signed by the real issuer key: valid while it lasted, expired now.
  const jwks = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  const key = await importJWK(jwks.json<{ keys: JWK[] }>().keys[0]!, "ES256");
  await jwtVerify(jwt, key, { currentDate: new Date(payload.iat! * 1000) });
  await expect(jwtVerify(jwt, key, { currentDate: now })).rejects.toThrow(
    '"exp" claim timestamp check failed',
  );
});

test("ISS-AUTH nobody without the offer secret gets an expired offer", async () => {
  const app = await appAt();
  for (const authorization of [undefined, "Bearer " + "y".repeat(52)]) {
    const response = await offer(
      app,
      { profile_id: "meera", holder_ref: "a".repeat(64), expired: true },
      authorization,
    );
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "unauthorized" });
  }
});

test("H3-STOPPED an offer takes no other value and no other field", async () => {
  const app = await appAt();
  for (const payload of [
    { profile_id: "meera", holder_ref: "a".repeat(64), expired: false },
    { profile_id: "meera", holder_ref: "a".repeat(64), expired: "true" },
    { profile_id: "meera", holder_ref: "a".repeat(64), expired: true, exp: 1 },
  ])
    expect(
      (await offer(app, payload, `Bearer ${offerSecret}`)).statusCode,
    ).toBe(400);
});
