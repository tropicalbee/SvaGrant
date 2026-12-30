import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, test, vi } from "vitest";

import { spkiFingerprint } from "../../../packages/verifier-core/src/request-object.js";
import {
  WalletStore,
  requestCredential,
  buildPresentation,
  sendVerifiedPresentation,
} from "../../../packages/wallet-core/src/index.js";
import {
  fetchRequest,
  type RequestTrust,
} from "../../../packages/wallet-core/src/request.js";
import { buildIssuerApp } from "../../synthetic-issuer/src/app.js";
import { buildHospitalApp } from "../src/app.js";
import { validatePublicBaseUrl } from "../src/config.js";
import { MemoryRequestStore, openid4vpUri } from "../src/oid4vp.js";
import {
  makeHarness,
  mintCredential,
  now,
  present,
  requiredClaims,
  sha256,
  type Credential,
} from "./support.js";

type Harness = Awaited<ReturnType<typeof makeHarness>>;
const opened: Harness[] = [];
afterEach(async () => {
  for (const h of opened.splice(0)) await h.app.close();
  vi.useRealTimers();
});
async function harness(issuer?: Credential, clock?: () => Date) {
  const h = await makeHarness({ issuer, now: clock });
  opened.push(h);
  return h;
}
interface Cross {
  nonce: string;
  audience: string;
  expires_at: string;
  request_uri: string;
  openid4vp_uri: string;
  state: string;
}
async function issue(h: Harness, extra: Record<string, unknown> = {}) {
  const challengeRef = randomUUID();
  const response = await h.app.inject({
    method: "POST",
    url: "/verifications/challenges",
    headers: h.bearer,
    payload: {
      challenge_ref: challengeRef,
      consent_request_id: randomUUID(),
      verification_request_id: randomUUID(),
      workflow_id: randomUUID(),
      operation: "book_appointment",
      policy_version: "1.0.0",
      required_claims: requiredClaims,
      cross_device: true,
      ...extra,
    },
  });
  return { challengeRef, response };
}
function bridge(
  h: Harness,
  received: { status: number; body: string }[] = [],
): typeof fetch {
  return async (input, init) => {
    expect(init?.redirect).toBe("error");
    if (init?.method === "GET") expect(init.credentials).toBe("omit");
    const requested =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    expect(new URL(requested).origin).toBe(
      "http://hospital.svagrant.localhost",
    );
    const response =
      init?.method === "POST"
        ? await h.app.inject({
            method: "POST",
            url: new URL(requested).pathname,
            payload: JSON.parse(init.body as string) as Record<string, unknown>,
          })
        : await h.app.inject({
            method: "GET",
            url: new URL(requested).pathname,
          });
    received.push({ status: response.statusCode, body: response.body });
    const contentType = response.headers["content-type"];
    return new Response(response.body, {
      status: response.statusCode,
      headers: {
        "content-type": typeof contentType === "string" ? contentType : "",
      },
    });
  };
}
async function trust(h: Harness): Promise<RequestTrust> {
  return {
    "demo-hospital": {
      jwk: h.receiptKey.pub,
      fingerprint: await spkiFingerprint(h.receiptKey.pub),
      responseOrigin: "http://hospital.svagrant.localhost",
    },
  };
}

test("VC-08_FIX_MINOR_failed_binding_leaves_request_store_capacity_unchanged", async () => {
  const h = await harness();
  const store = new MemoryRequestStore();
  const app = buildHospitalApp({
    config: h.config,
    repository: h.memory.repository,
    challenges: h.challenges,
    now: () => now,
    requestStore: store,
    logStream: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  });
  try {
    const bound = { ...h, app };
    const first = await issue(bound);
    expect(first.response.statusCode).toBe(200);
    await h.memory.repository.markBindingConsumed(first.challengeRef);
    const refused = await issue(bound, { challenge_ref: first.challengeRef });
    expect(refused.response.statusCode).toBe(409);
    expect(refused.response.json()).toMatchObject({
      error: { code: "NONCE_REPLAY" },
    });
    const expiry = new Date(now.getTime() + 300000);
    for (let i = 0; i < 999; i++)
      expect(store.put("signed-request-fixture", expiry, now)).toBeTypeOf(
        "string",
      );
    expect(store.put("over-capacity", expiry, now)).toBeUndefined();
    const original = await app.inject({
      method: "GET",
      url: new URL(first.response.json<Cross>().request_uri).pathname,
    });
    expect(original.statusCode).toBe(200);
  } finally {
    await app.close();
  }
});

test.each([
  {
    name: "VC-01_U3_request_roundtrip_to_real_wallet_presentation",
    alterState: false,
  },
  { name: "VC-12_U3_wallet_roundtrip_refuses_altered_state", alterState: true },
])("$name", async ({ alterState }) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  await mkdir(join(root, ".scratch"), { recursive: true });
  const issuer = await buildIssuerApp({
    keyDirectory: await mkdtemp(join(root, ".scratch/U3-ISSUER-")),
    issuer: "https://issuer.synthetic.test",
    offerSecret: "ISS-AUTH-hospital-offer-" + "x".repeat(32),
    profilesFile: join(root, "fixtures/identities.test.json"),
    logStream: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  });
  const store = new WalletStore({
    indexedDB: new IDBFactory(),
    databaseName: randomUUID(),
  });
  try {
    await store.createProfile("meera", "TEST_PRIVATE_U3_PASSWORD");
    await store.unlock("meera", "TEST_PRIVATE_U3_PASSWORD");
    const offer = await issuer.inject({
      method: "POST",
      url: "/offers",
      headers: {
        authorization: "Bearer ISS-AUTH-hospital-offer-" + "x".repeat(32),
      },
      payload: { profile_id: "meera", holder_ref: "a".repeat(64) },
    });
    expect(offer.statusCode).toBe(201);
    await requestCredential(store, "meera", {
      url: "https://issuer.synthetic.test",
      identifier: "https://issuer.synthetic.test",
      preAuthorizedCode: offer.json<{ pre_authorized_code: string }>()
        .pre_authorized_code,
      fetch: async (input, init) => {
        if (typeof init?.body !== "string")
          throw new Error("Expected issuance body");
        const response = await issuer.inject({
          method: "POST",
          url: new URL(input instanceof Request ? input.url : input).pathname,
          headers: {
            authorization:
              new Headers(init?.headers).get("authorization") ?? "",
          },
          payload: JSON.parse(init.body) as Record<string, unknown>,
        });
        return new Response(response.body, {
          status: response.statusCode,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const jwks = await issuer.inject({
      method: "GET",
      url: "/.well-known/jwks.json",
    });
    const publicKey = jwks.json<{ keys: JsonWebKey[] }>().keys[0]!;
    const h = await harness();
    h.config.trustedIssuers = { "https://issuer.synthetic.test": [publicKey] };
    h.setStatusResponse(async () => {
      const list = await issuer.inject({
        method: "GET",
        url: "/status-lists/1",
      });
      return new Response(list.body, {
        status: list.statusCode,
        headers: { "content-type": "application/statuslist+jwt" },
      });
    });
    const issued = await issue(h);
    expect(issued.response.statusCode).toBe(200);
    const body = issued.response.json<Cross>();
    const trusted = await trust(h);
    const received: { status: number; body: string }[] = [];
    const fetchImpl = bridge(h, received);
    const verified = await fetchRequest(
      openid4vpUri(body.audience, body.request_uri),
      {
        trusted,
        approvedClaims: requiredClaims,
        fetch: fetchImpl,
        now,
      },
    );
    const presentation = await buildPresentation(store, "meera", {
      approvedClaims: verified.claims,
      audience: verified.clientId,
      nonce: verified.nonce,
    });
    if (alterState) {
      const changedState =
        (verified.state[0] === "a" ? "b" : "a") + verified.state.slice(1);
      await expect(
        sendVerifiedPresentation(
          presentation,
          { ...verified, state: changedState },
          trusted,
          issued.challengeRef,
          fetchImpl,
        ),
      ).rejects.toThrow("Unable to send presentation");
      expect(received.at(-1)!.status).toBe(422);
      expect(JSON.parse(received.at(-1)!.body)).toMatchObject({
        error: { code: "STATE_MISMATCH" },
      });
      expect(h.challenges.isConsumed(body.nonce)).toBe(false);
    }
    const result = await sendVerifiedPresentation(
      presentation,
      verified,
      trusted,
      issued.challengeRef,
      fetchImpl,
    );
    expect(result).toEqual({ status: 200, result: "VERIFIED" });
    expect(received.at(-1)!.status).toBe(200);
    expect(JSON.parse(received.at(-1)!.body)).toEqual({ result: "VERIFIED" });
    expect(h.challenges.isConsumed(body.nonce)).toBe(true);
  } finally {
    await store.close();
    await issuer.close();
  }
});

test("VC-08_U3_request_uri_replayed_and_nonce_reuse_refused", async () => {
  const credential = await mintCredential();
  const h = await harness(credential);
  const issued = await issue(h);
  expect(issued.response.statusCode).toBe(200);
  const body = issued.response.json<Cross>();
  const path = new URL(body.request_uri).pathname;
  const first = await h.app.inject({ method: "GET", url: path });
  expect(first.statusCode).toBe(200);
  expect(first.headers["cache-control"]).toBe("no-store");
  expect(first.headers["content-type"]).toContain(
    "application/oauth-authz-req+jwt",
  );
  const second = await h.app.inject({ method: "GET", url: path });
  expect(second.statusCode).toBe(410);
  expect(second.json<{ error: { code: string } }>().error.code).toBe(
    "REQUEST_URI_REPLAYED",
  );
  const presentation = await present(credential, { nonce: body.nonce });
  const payload = {
    challenge_ref: issued.challengeRef,
    presentation,
    state: body.state,
  };
  expect(
    (
      await h.app.inject({
        method: "POST",
        url: "/verifications/presentations",
        payload,
      })
    ).json(),
  ).toEqual({ result: "VERIFIED" });
  const replay = await h.app.inject({
    method: "POST",
    url: "/verifications/presentations",
    payload,
  });
  expect(replay.statusCode).toBe(409);
  expect(replay.json<{ error: { code: string } }>().error.code).toBe(
    "NONCE_REPLAY",
  );
});

test("VC-12_U3_state_mismatch_does_not_consume_nonce", async () => {
  const credential = await mintCredential();
  const h = await harness(credential);
  const issued = await issue(h);
  expect(issued.response.statusCode).toBe(200);
  const body = issued.response.json<Cross>();
  const binding = await h.memory.repository.findBinding(issued.challengeRef);
  expect(binding?.stateSha256).toBe(sha256(body.state));
  const presentation = await present(credential, { nonce: body.nonce });
  for (const state of [undefined, "", "TEST_PRIVATE_WRONG_STATE"]) {
    const response = await h.app.inject({
      method: "POST",
      url: "/verifications/presentations",
      payload: {
        challenge_ref: issued.challengeRef,
        presentation,
        ...(state !== undefined ? { state } : {}),
      },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json<{ error: { code: string } }>().error.code).toBe(
      "STATE_MISMATCH",
    );
    expect(h.challenges.isConsumed(body.nonce)).toBe(false);
  }
  const valid = await h.app.inject({
    method: "POST",
    url: "/verifications/presentations",
    payload: {
      challenge_ref: issued.challengeRef,
      presentation,
      state: body.state,
    },
  });
  expect(valid.json()).toEqual({ result: "VERIFIED" });
});

test("CONS-03_U3_expired_request_uri_returns_fixed_error", async () => {
  let current = new Date(now);
  const h = await harness(undefined, () => current);
  const issued = await issue(h);
  expect(issued.response.statusCode).toBe(200);
  current = new Date(now.getTime() + 301000);
  const response = await h.app.inject({
    method: "GET",
    url: new URL(issued.response.json<Cross>().request_uri).pathname,
  });
  expect(response.statusCode).toBe(410);
  expect(response.json<{ error: { code: string } }>().error.code).toBe(
    "REQUEST_URI_EXPIRED",
  );
});

test("PRIV-07_U3_request_uri_and_cross_device_string_carry_no_secret", async () => {
  const h = await harness();
  const issued = await issue(h);
  expect(issued.response.statusCode).toBe(200);
  const body = issued.response.json<Cross>();
  const qr = openid4vpUri(body.audience, body.request_uri);
  for (const value of [
    body.nonce,
    body.state,
    "full_name",
    "date_of_birth",
    "TEST_PRIVATE_",
  ]) {
    expect(qr).not.toContain(value);
    expect(body.request_uri).not.toContain(value);
  }
  expect(h.logs.join("")).not.toContain(body.nonce);
  expect(h.logs.join("")).not.toContain(body.state);
  expect(h.logs.join("")).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
  expect(new URL(body.request_uri).search).toBe("");
  expect(new URL(qr).searchParams.get("client_id")).toBe("demo-hospital");
  expect(new URL(qr).searchParams.get("request_uri")).toBe(body.request_uri);
  expect(Object.keys(body).sort()).toEqual([
    "audience",
    "expires_at",
    "nonce",
    "openid4vp_uri",
    "request_uri",
    "state",
  ]);
});

test("VC-01_U3_hop_challenge_response_carries_the_openid4vp_string", async () => {
  const h = await harness();
  const body = (await issue(h)).response.json<Cross>();
  expect(body.openid4vp_uri.startsWith("openid4vp://?")).toBe(true);
  const parsed = new URL(body.openid4vp_uri);
  expect(parsed.searchParams.get("request_uri")).toBe(body.request_uri);
  expect(parsed.searchParams.get("client_id")).toBe(body.audience);
  expect(body.openid4vp_uri).toBe(
    openid4vpUri(body.audience, body.request_uri),
  );
  for (const value of [body.nonce, body.state])
    expect(body.openid4vp_uri).not.toContain(value);
  const plain = await h.app.inject({
    method: "POST",
    url: "/verifications/challenges",
    headers: h.bearer,
    payload: {
      challenge_ref: randomUUID(),
      consent_request_id: randomUUID(),
      verification_request_id: randomUUID(),
      workflow_id: randomUUID(),
      operation: "book_appointment",
      policy_version: "1.0.0",
      required_claims: requiredClaims,
    },
  });
  expect(plain.statusCode).toBe(200);
  expect(Object.keys(plain.json<object>()).sort()).toEqual([
    "audience",
    "expires_at",
    "nonce",
  ]);
});

test("VC-11_U3_memory_store_capacity_is_bounded_and_expired_rows_are_pruned", async () => {
  const store = new MemoryRequestStore();
  const expiry = new Date(now.getTime() + 300000);
  for (let i = 0; i < 1000; i++)
    expect(store.put("signed-request-fixture", expiry, now)).toBeTypeOf(
      "string",
    );
  expect(store.put("signed-request-fixture", expiry, now)).toBeUndefined();
  const h = await harness();
  const full = buildHospitalApp({
    config: h.config,
    repository: h.memory.repository,
    challenges: h.challenges,
    now: () => now,
    requestStore: store,
    logStream: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  });
  try {
    const response = await full.inject({
      method: "POST",
      url: "/verifications/challenges",
      headers: h.bearer,
      payload: {
        challenge_ref: randomUUID(),
        consent_request_id: randomUUID(),
        verification_request_id: randomUUID(),
        workflow_id: randomUUID(),
        operation: "book_appointment",
        policy_version: "1.0.0",
        required_claims: requiredClaims,
        cross_device: true,
      },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json<{ error: { code: string } }>().error.code).toBe(
      "GATEWAY_UNAVAILABLE",
    );
  } finally {
    await full.close();
  }
  const later = new Date(expiry.getTime() + 1000);
  expect(
    store.put("next-signed-request", new Date(later.getTime() + 300000), later),
  ).toBeTypeOf("string");
});

test.each([
  "http://foreign.example",
  "https://user@hospital.test",
  "https://hospital.test/path",
  "https://hospital.test?token=TEST_PRIVATE_VALUE",
  "https://hospital.test#fragment",
])("VC-11_U3_invalid_public_base_stops_startup %s", (value) => {
  expect(() => validatePublicBaseUrl(value)).toThrow(
    "Invalid hospital public base URL",
  );
});

test("VC-11_U3_assisted_method_does_not_issue_digital_request", async () => {
  const h = await harness();
  expect(
    (await issue(h, { verification_method: "assisted_manual" })).response
      .statusCode,
  ).toBe(422);
});
