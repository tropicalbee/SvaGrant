import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { IDBFactory } from "fake-indexeddb";
import { decodeJwt, decodeProtectedHeader } from "jose";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "vitest";

import { verifyPresentation } from "../../verifier-core/src/index.js";
import { buildIssuerApp } from "../../../services/synthetic-issuer/src/app.js";
import {
  WalletStore,
  requestCredential,
  buildPresentation,
  sendPresentation,
  sendVerifiedPresentation,
  spkiFingerprint,
  type VerifiedRequest,
} from "../src/index.js";

let issuer: Awaited<ReturnType<typeof buildIssuerApp>>;
let issuerKey: JsonWebKey;
let store: WalletStore;
let factory: IDBFactory;
let databaseName: string;
let publicJwk: JsonWebKey;
const issuerUrl = "https://issuer.synthetic.test";
const offerSecret = "ISS-AUTH-wallet-offer-" + "x".repeat(32);
const audience = "urn:svagrant:hospital";
const nonce = crypto.randomUUID();
const approvedClaims = ["full_name", "age_over_18"];
const password = "TEST_PRIVATE_PRESENT_PASSWORD_51C3";
const publicOnly = (key: JsonWebKey) => ({
  kty: key.kty,
  crv: key.crv,
  x: key.x,
  y: key.y,
});
let sentIssuance: { proof: { proof_type: string; jwt: string } }[];

const issuerFetch: typeof fetch = async (input, init) => {
  expect(init?.redirect).toBe("error");
  const path = new URL(input instanceof Request ? input.url : input).pathname;
  const payload = JSON.parse(init!.body as string) as Record<string, unknown>;
  if (path === "/credentials")
    sentIssuance.push(
      payload as { proof: { proof_type: string; jwt: string } },
    );
  const response = await issuer.inject({
    method: "POST",
    url: path,
    headers: {
      authorization: new Headers(init?.headers).get("authorization") ?? "",
    },
    payload,
  });
  return new Response(response.body, {
    status: response.statusCode,
    headers: { "content-type": "application/json" },
  });
};
let statusList = { uri: `${issuerUrl}/status-lists/1`, token: "" };
const config = () => ({
  audience,
  nonce,
  requiredClaims: approvedClaims,
  trustedIssuers: { [issuerUrl]: [issuerKey] },
  statusList,
});

beforeAll(async () => {
  const scratch = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../.scratch",
  );
  await mkdir(scratch, { recursive: true });
  issuer = await buildIssuerApp({
    keyDirectory: await mkdtemp(join(scratch, "P1-WALLET-PRESENT-")),
    issuer: issuerUrl,
    offerSecret,
    profilesFile: fileURLToPath(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
    ),
    logStream: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  });
  const response = await issuer.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  issuerKey = response.json<{ keys: JsonWebKey[] }>().keys[0]!;
});
beforeEach(async () => {
  factory = new IDBFactory();
  databaseName = crypto.randomUUID();
  store = new WalletStore({ indexedDB: factory, databaseName });
  publicJwk = await store.createProfile("meera", password);
  await store.unlock("meera", password);
  sentIssuance = [];
});
afterEach(async () => {
  await store.close();
});
afterAll(async () => {
  await issuer.close();
});

async function issue() {
  await requestCredential(store, "meera", {
    url: issuerUrl,
    identifier: issuerUrl,
    preAuthorizedCode: await credentialCode(),
    fetch: issuerFetch,
  });
  const list = await issuer.inject({ method: "GET", url: "/status-lists/1" });
  statusList = { ...statusList, token: list.body };
}
async function credentialCode() {
  const response = await issuer.inject({
    method: "POST",
    url: "/offers",
    headers: { authorization: `Bearer ${offerSecret}` },
    payload: { profile_id: "meera", holder_ref: "a".repeat(64) },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ pre_authorized_code: string }>().pre_authorized_code;
}
async function present(overrides = {}) {
  return buildPresentation(store, "meera", {
    approvedClaims,
    audience,
    nonce,
    ...overrides,
  });
}

test("ISS-AUTH-28_VC-06_WP-01: issue encrypted holder-bound credential and present exactly the approved claims", async () => {
  await issue();
  expect(sentIssuance).toHaveLength(1);
  expect(Object.keys(sentIssuance[0]!)).toEqual(["proof"]);
  expect(sentIssuance[0]!.proof.proof_type).toBe("jwt");
  expect(decodeProtectedHeader(sentIssuance[0]!.proof.jwt)).toEqual({
    typ: "openid4vci-proof+jwt",
    alg: "ES256",
    jwk: publicOnly(publicJwk),
  });
  expect(decodeJwt(sentIssuance[0]!.proof.jwt).aud).toBe(issuerUrl);
  const presentation = await present();
  const result = await verifyPresentation(presentation, config());
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("Expected a valid synthetic presentation");
  expect(Object.keys(result.claims).sort()).toEqual([
    "age_over_18",
    "full_name",
  ]);
  expect(result.claims.full_name === "Meera Demo TEST_PRIVATE_NAME_7F2A").toBe(
    true,
  );
  expect(result.claims.age_over_18).toBe(true);
  expect(result.holderJwk).toEqual(publicOnly(publicJwk));
  const credential = (await store.listCredentials("meera"))[0]!;
  const open = factory.open(databaseName, 1);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(new Error("Test storage unavailable"));
  });
  try {
    const records = await new Promise<{ ciphertext: ArrayBuffer }[]>(
      (resolve, reject) => {
        const tx = db.transaction("credentials", "readonly");
        const query = tx.objectStore("credentials").getAll();
        tx.oncomplete = () =>
          resolve(query.result as { ciphertext: ArrayBuffer }[]);
        tx.onabort = () => reject(new Error("Test storage unavailable"));
      },
    );
    expect(records).toHaveLength(1);
    expect(
      new TextDecoder().decode(records[0]!.ciphertext).includes(credential),
    ).toBe(false);
  } finally {
    db.close();
  }
});

test("WP-02: every disclosure is approved and withheld marker values appear nowhere", async () => {
  await issue();
  const presentation = await present();
  const parts = presentation.split("~");
  const disclosures = parts
    .slice(1, -1)
    .map(
      (part) =>
        JSON.parse(Buffer.from(part, "base64url").toString()) as [
          string,
          string,
          unknown,
        ],
    );
  expect(disclosures.map((disclosure) => disclosure[1]).sort()).toEqual([
    "age_over_18",
    "full_name",
  ]);
  const encoded = JSON.stringify([
    JSON.parse(
      Buffer.from(parts[0]!.split(".")[1]!, "base64url").toString(),
    ) as unknown,
    ...disclosures,
    JSON.parse(
      Buffer.from(parts.at(-1)!.split(".")[1]!, "base64url").toString(),
    ) as unknown,
  ]);
  const profiles = JSON.parse(
    await readFile(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, Record<string, unknown>>;
  for (const [name, value] of Object.entries(profiles.meera!)) {
    if (
      !approvedClaims.includes(name) &&
      typeof value === "string" &&
      value.includes("TEST_PRIVATE_")
    ) {
      expect(presentation.includes(value)).toBe(false);
      expect(encoded.includes(value)).toBe(false);
    }
  }
});

test("WP-03: a locked profile cannot request build or sign and makes no issuance call", async () => {
  store.lock();
  await expect(issue()).rejects.toThrow("Wallet locked");
  await expect(present()).rejects.toThrow("Wallet locked");
  await expect(store.sign("meera", new Uint8Array([1]))).rejects.toThrow(
    "Wallet locked",
  );
  expect(sentIssuance).toEqual([]);
});

test("WP-04: empty duplicate unknown and metadata claims never produce a presentation", async () => {
  await issue();
  for (const approvedClaims of [
    [],
    ["full_name", "full_name"],
    ["not_a_claim"],
    ["iss"],
    [" "],
  ]) {
    await expect(present({ approvedClaims })).rejects.toThrow(
      "Unable to build presentation",
    );
  }
});

test("WP-05: only an own-property trusted verifier destination receives one post with redirects forbidden", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push({
      url:
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      init,
    });
    return Promise.resolve(
      Response.json({ result: "VERIFIED" }, { status: 200 }),
    );
  };
  const challengeRef = crypto.randomUUID();
  const trusted = { hospital: "https://hospital.synthetic.test/verify" };
  for (const id of ["unknown", "https://attacker.invalid/verify", "toString"]) {
    await expect(
      sendPresentation(
        "synthetic-presentation",
        id,
        trusted,
        challengeRef,
        fetchImpl,
      ),
    ).rejects.toThrow("Unable to send presentation");
  }
  expect(calls).toEqual([]);
  expect(
    await sendPresentation(
      "synthetic-presentation",
      "hospital",
      trusted,
      challengeRef,
      fetchImpl,
    ),
  ).toEqual({ status: 200, result: "VERIFIED" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(trusted.hospital);
  expect(calls[0]!.init).toMatchObject({
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      challenge_ref: challengeRef,
      presentation: "synthetic-presentation",
    }),
  });
});

test("WP-06: Meera cannot request or decrypt Tara's credentials", async () => {
  await store.createProfile("tara", "TEST_PRIVATE_TARA_PASSWORD_2B9");
  await store.unlock("tara", "TEST_PRIVATE_TARA_PASSWORD_2B9");
  await store.storeCredential("tara", "TEST_PRIVATE_TARA_CREDENTIAL_4F2");
  await store.unlock("meera", password);
  await expect(
    buildPresentation(store, "tara", { approvedClaims, audience, nonce }),
  ).rejects.toThrow("Wallet locked");
  await expect(
    requestCredential(store, "tara", {
      url: issuerUrl,
      identifier: issuerUrl,
      preAuthorizedCode: "unused",
      fetch: issuerFetch,
    }),
  ).rejects.toThrow("Wallet locked");
  expect(sentIssuance).toEqual([]);
});

test("WP-07: holder proof cannot be reused for another nonce or audience", async () => {
  await issue();
  const presentation = await present();
  expect(
    await verifyPresentation(presentation, {
      ...config(),
      nonce: crypto.randomUUID(),
    }),
  ).toEqual({ ok: false, code: "INVALID_SIGNATURE" });
  expect(
    await verifyPresentation(presentation, {
      ...config(),
      audience: "urn:svagrant:attendant",
    }),
  ).toEqual({ ok: false, code: "VERIFIER_MISMATCH" });
});

test("WP-04: caller mutation cannot broaden the approved claim snapshot", async () => {
  await issue();
  const mutableClaims = [...approvedClaims];
  const pending = present({ approvedClaims: mutableClaims });
  mutableClaims.push("gender");
  const result = await verifyPresentation(await pending, config());
  expect(result.ok).toBe(true);
  if (result.ok)
    expect(Object.keys(result.claims).sort()).toEqual([
      "age_over_18",
      "full_name",
    ]);
});

test("WP-03: lock and re-unlock cancels pending issuance before any credential is stored", async () => {
  let ready!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = requestCredential(store, "meera", {
    url: issuerUrl,
    identifier: issuerUrl,
    preAuthorizedCode: await credentialCode(),
    fetch: async (input, init) => {
      const response = await issuerFetch(input, init);
      ready();
      await waiting;
      return response;
    },
  });
  await started;
  store.lock();
  await store.unlock("meera", password);
  release();
  await expect(pending).rejects.toThrow("Wallet locked");
  expect(await store.listCredentials("meera")).toEqual([]);
});

test("ISS-AUTH-29_VC-08_bad_code_is_exchanged_and_leaves_no_credential", async () => {
  const calls: { path: string; body: unknown }[] = [];
  await expect(
    requestCredential(store, "meera", {
      url: issuerUrl,
      identifier: issuerUrl,
      preAuthorizedCode: "invalid-code",
      fetch: async (input, init) => {
        calls.push({
          path: new URL(input instanceof Request ? input.url : input).pathname,
          body: JSON.parse(init!.body as string) as unknown,
        });
        return issuerFetch(input, init);
      },
    }),
  ).rejects.toThrow("Unable to request credential");
  expect(calls).toEqual([
    {
      path: "/token",
      body: {
        grant_type: "urn:ietf:params:oauth:grant-type:pre-authorized_code",
        "pre-authorized_code": "invalid-code",
      },
    },
  ]);
  expect(await store.listCredentials("meera")).toEqual([]);
});

test("ISS-AUTH-30_PRIV-07_issuance_snapshots_issuer_destination_and_identity", async () => {
  const calls: string[] = [];
  let foreignCalls = 0;
  const options = {
    url: issuerUrl,
    identifier: issuerUrl,
    preAuthorizedCode: await credentialCode(),
    fetch: (async (input, init) => {
      calls.push(input instanceof Request ? input.url : input.toString());
      const response = await issuerFetch(input, init);
      if (
        new URL(input instanceof Request ? input.url : input).pathname ===
        "/token"
      ) {
        options.url = "https://foreign.test";
        options.identifier = "https://foreign.test";
        options.fetch = () => {
          foreignCalls++;
          return Promise.reject(new Error("Foreign destination"));
        };
      }
      return response;
    }) as typeof fetch,
  };
  await requestCredential(store, "meera", options);
  expect(calls).toEqual([`${issuerUrl}/token`, `${issuerUrl}/credentials`]);
  expect(foreignCalls).toBe(0);
  const credential = (await store.listCredentials("meera"))[0]!;
  expect(decodeJwt(credential.split("~")[0]!).cnf).toEqual({
    jwk: publicOnly(publicJwk),
  });
});

test("WP-05: redirects invalid destinations and transport errors fail with fixed messages", async () => {
  const challengeRef = crypto.randomUUID();
  const redirect: typeof fetch = () =>
    Promise.resolve(
      new Response(null, {
        status: 307,
        headers: { location: "https://attacker.invalid" },
      }),
    );
  await expect(
    sendPresentation(
      "synthetic-presentation",
      "hospital",
      { hospital: "https://hospital.synthetic.test/verify" },
      challengeRef,
      redirect,
    ),
  ).rejects.toThrow("Unable to send presentation");
  let calls = 0;
  const failing: typeof fetch = () => {
    calls++;
    return Promise.reject(new Error("TEST_PRIVATE_TRANSPORT_ERROR_7D2"));
  };
  await expect(
    sendPresentation(
      "synthetic-presentation",
      "hospital",
      { hospital: "file:///private" },
      challengeRef,
      failing,
    ),
  ).rejects.toThrow("Unable to send presentation");
  expect(calls).toBe(0);
  await expect(
    sendPresentation(
      "synthetic-presentation",
      "hospital",
      { hospital: "https://hospital.synthetic.test/verify" },
      challengeRef,
      failing,
    ),
  ).rejects.toThrow("Unable to send presentation");
  expect(calls).toBe(1);
});

test("WP-05: the challenge reference is checked and sent with the presentation", async () => {
  const trusted = { hospital: "https://hospital.synthetic.test/verify" };
  const bodies: unknown[] = [];
  const reply =
    (body: unknown, status = 200): typeof fetch =>
    (_input, init) => {
      bodies.push(JSON.parse(init?.body as string));
      return Promise.resolve(Response.json(body, { status }));
    };
  for (const bad of [
    "",
    "not-a-uuid",
    "TEST_PRIVATE_REF",
    `${crypto.randomUUID()}x`,
  ]) {
    await expect(
      sendPresentation(
        "synthetic-presentation",
        "hospital",
        trusted,
        bad,
        reply({ result: "VERIFIED" }),
      ),
    ).rejects.toThrow("Unable to send presentation");
  }
  expect(bodies).toEqual([]);
  const challengeRef = crypto.randomUUID();
  expect(
    await sendPresentation(
      "synthetic-presentation",
      "hospital",
      trusted,
      challengeRef,
      reply({ result: "REJECTED" }),
    ),
  ).toEqual({ status: 200, result: "REJECTED" });
  expect(bodies).toEqual([
    { challenge_ref: challengeRef, presentation: "synthetic-presentation" },
  ]);
});

test("WP-05: a verifier reply other than VERIFIED or REJECTED throws", async () => {
  const trusted = { hospital: "https://hospital.synthetic.test/verify" };
  const challengeRef = crypto.randomUUID();
  const replies: Response[] = [
    Response.json({ result: "OK" }),
    Response.json({ result: "verified" }),
    Response.json({}),
    Response.json("VERIFIED"),
    Response.json(null),
    new Response("not json", { status: 200 }),
    new Response(null, { status: 204 }),
    Response.json({ error: "TEST_PRIVATE_VERIFIER_TEXT" }, { status: 502 }),
  ];
  for (const response of replies)
    await expect(
      sendPresentation(
        "synthetic-presentation",
        "hospital",
        trusted,
        challengeRef,
        () => Promise.resolve(response),
      ),
    ).rejects.toThrow("Unable to send presentation");
});

async function verifiedDestination() {
  const verified: VerifiedRequest = {
    clientId: "hospital",
    nonce: "n".repeat(43),
    state: "s".repeat(43),
    responseUri: "https://hospital.synthetic.test/verifications/presentations",
    claims: approvedClaims,
    expiresAt: new Date(Date.now() + 300000),
  };
  const trusted = {
    hospital: {
      jwk: publicJwk,
      fingerprint: await spkiFingerprint(publicJwk),
      responseOrigin: "https://hospital.synthetic.test",
    },
  };
  return { verified, trusted };
}

test("VC-12_FIX_WALLET_verified_send_posts_exact_state_and_challenge", async () => {
  const { verified, trusted } = await verifiedDestination();
  const challengeRef = crypto.randomUUID();
  const calls: { input: unknown; init: RequestInit | undefined }[] = [];
  const result = await sendVerifiedPresentation(
    "synthetic-presentation",
    verified,
    trusted,
    challengeRef,
    (input, init) => {
      calls.push({ input, init });
      return Promise.resolve(Response.json({ result: "VERIFIED" }));
    },
  );
  expect(result).toEqual({ status: 200, result: "VERIFIED" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.input).toBe(verified.responseUri);
  expect(calls[0]!.init).toMatchObject({
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
  });
  expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({
    challenge_ref: challengeRef,
    presentation: "synthetic-presentation",
    state: verified.state,
  });
});

test.each([
  { responseUri: "https://foreign.test/verifications/presentations" },
  {
    responseUri:
      "https://hospital.synthetic.test:444/verifications/presentations",
  },
  { responseUri: "https://hospital.synthetic.test/another-path" },
  {
    responseUri:
      "https://user@hospital.synthetic.test/verifications/presentations",
  },
  {
    responseUri:
      "https://hospital.synthetic.test/verifications/presentations?secret=x",
  },
  {
    responseUri:
      "https://hospital.synthetic.test/verifications/presentations#fragment",
  },
  { clientId: "unknown" },
  { clientId: "toString" },
  { state: "" },
])(
  "VC-07_FIX_WALLET_verified_send_refuses_destination_before_fetch %j",
  async (change) => {
    const { verified, trusted } = await verifiedDestination();
    let calls = 0;
    await expect(
      sendVerifiedPresentation(
        "synthetic-presentation",
        { ...verified, ...change },
        trusted,
        crypto.randomUUID(),
        () => {
          calls++;
          return Promise.resolve(Response.json({ result: "VERIFIED" }));
        },
      ),
    ).rejects.toThrow("Unable to send presentation");
    expect(calls).toBe(0);
  },
);

test.each(["status", "redirected"])(
  "VC-07_FIX_WALLET_verified_send_refuses_redirect_%s",
  async (kind) => {
    const { verified, trusted } = await verifiedDestination();
    const response = Response.json(
      { result: "VERIFIED" },
      { status: kind === "status" ? 307 : 200 },
    );
    if (kind === "redirected")
      Object.defineProperty(response, "redirected", { value: true });
    let calls = 0;
    await expect(
      sendVerifiedPresentation(
        "synthetic-presentation",
        verified,
        trusted,
        crypto.randomUUID(),
        (_input, init) => {
          calls++;
          expect(init?.redirect).toBe("error");
          return Promise.resolve(response);
        },
      ),
    ).rejects.toThrow("Unable to send presentation");
    expect(calls).toBe(1);
  },
);
