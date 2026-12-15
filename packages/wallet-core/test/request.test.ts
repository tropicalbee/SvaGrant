import {
  decodeJwt,
  exportJWK,
  generateKeyPair,
  importJWK,
  SignJWT,
} from "jose";
import { expect, test } from "vitest";

import { signRequestObject } from "../../verifier-core/src/request-object.js";
import {
  fetchRequest,
  parseRequestUri,
  spkiFingerprint,
  verifyRequestObject,
  type RequestTrust,
} from "../src/request.js";

const now = new Date("2026-12-14T00:00:00Z");
const clientId = "demo-hospital";
const responseUri = "https://hospital.test/verifications/presentations";
const claims = ["full_name", "date_of_birth"];
const nonce = "a".repeat(43),
  state = "b".repeat(43);
const uri =
  "openid4vp://?" +
  new URLSearchParams({
    client_id: clientId,
    request_uri: "https://hospital.test/oid4vp/requests/" + "c".repeat(43),
  }).toString();
async function fixture() {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = {
    ...(await exportJWK(pair.privateKey)),
    kid: "test-request",
  };
  const publicJwk = {
    ...(await exportJWK(pair.publicKey)),
    kid: "test-request",
  };
  const trusted: RequestTrust = {
    [clientId]: {
      jwk: publicJwk,
      fingerprint: await spkiFingerprint(publicJwk),
      responseOrigin: "https://hospital.test",
    },
  };
  const token = await signRequestObject(privateJwk, {
    clientId,
    responseUri,
    claims,
    policyClaims: claims,
    nonce,
    state,
    now,
    expiresAt: new Date(now.getTime() + 300000),
  });
  const options = { clientId, trusted, approvedClaims: claims, now };
  async function mint(
    extra: Record<string, unknown> = {},
    header: Record<string, unknown> = {},
  ) {
    return new SignJWT({ ...decodeJwt(token), ...extra })
      .setProtectedHeader({
        alg: "ES256",
        typ: "oauth-authz-req+jwt",
        kid: "test-request",
        ...header,
      })
      .sign(await importJWK(privateJwk, "ES256"));
  }
  return { token, options, mint, publicJwk };
}

test("VC-01_U3_spki_fingerprint_matches_independent_cryptography_vector", async () => {
  expect(
    await spkiFingerprint({
      kty: "EC",
      crv: "P-256",
      x: "CixUtJqa0YppTWDtVz3M31kYMeJ2pbhGLDW8l0_b93E",
      y: "8-H8DwsoTHFwC_Eb6ShtlBzF9ubrQqvhWsiAJqsEs_A",
    }),
  ).toBe("2a7147adc4857dfdbc47d18ae64d8d312ee8727ede48b5755edfe7eb1412bf47");
});

test("VC-01_U3_verifies_signed_request_and_returns_only_presentation_inputs", async () => {
  const f = await fixture();
  expect(await verifyRequestObject(f.token, f.options)).toEqual({
    clientId,
    nonce,
    state,
    responseUri,
    claims,
    expiresAt: new Date(now.getTime() + 300000),
  });
});

test("VC-02_U3_modified_payload_and_wrong_signing_key_are_refused", async () => {
  const f = await fixture();
  const parts = f.token.split(".");
  parts[1] = Buffer.from(
    JSON.stringify({ ...decodeJwt(f.token), nonce: "z".repeat(43) }),
  ).toString("base64url");
  await expect(
    verifyRequestObject(parts.join("."), f.options),
  ).rejects.toHaveProperty("code", "REQUEST_BAD_SIGNATURE");
  const other = await generateKeyPair("ES256");
  const wrong = await new SignJWT(decodeJwt(f.token))
    .setProtectedHeader({
      alg: "ES256",
      typ: "oauth-authz-req+jwt",
      kid: "test-request",
    })
    .sign(other.privateKey);
  await expect(verifyRequestObject(wrong, f.options)).rejects.toHaveProperty(
    "code",
    "REQUEST_BAD_SIGNATURE",
  );
});

test("VC-02_U3_none_and_wrong_typ_are_refused", async () => {
  const f = await fixture();
  const none =
    Buffer.from(
      JSON.stringify({
        alg: "none",
        typ: "oauth-authz-req+jwt",
        kid: "test-request",
      }),
    ).toString("base64url") +
    "." +
    f.token.split(".")[1] +
    ".";
  await expect(verifyRequestObject(none, f.options)).rejects.toHaveProperty(
    "code",
    "REQUEST_MALFORMED",
  );
  await expect(
    verifyRequestObject(await f.mint({}, { typ: "JWT" }), f.options),
  ).rejects.toHaveProperty("code", "REQUEST_MALFORMED");
});

test("VC-04_U3_unknown_verifier_and_fingerprint_mismatch_are_refused", async () => {
  const f = await fixture();
  await expect(
    verifyRequestObject(f.token, { ...f.options, trusted: {} }),
  ).rejects.toHaveProperty("code", "REQUEST_UNKNOWN_VERIFIER");
  const trusted: RequestTrust = {
    [clientId]: {
      ...f.options.trusted[clientId]!,
      fingerprint: "0".repeat(64),
    },
  };
  await expect(
    verifyRequestObject(f.token, { ...f.options, trusted }),
  ).rejects.toHaveProperty("code", "REQUEST_UNKNOWN_VERIFIER");
});

test.each([
  { iss: "another-verifier" },
  { client_id: "another-verifier" },
  { response_uri: "https://foreign.test/verifications/presentations" },
])("VC-07_U3_client_and_response_origin_mismatch_refused %j", async (extra) => {
  const f = await fixture();
  await expect(
    verifyRequestObject(await f.mint(extra), f.options),
  ).rejects.toHaveProperty("code", "REQUEST_MALFORMED");
});

test("VC-10_U3_wallet_refuses_signed_claims_beyond_approval", async () => {
  const f = await fixture();
  const token = await f.mint({
    dcql_query: {
      credentials: [
        {
          id: "identity",
          format: "dc+sd-jwt",
          meta: { vct_values: ["demo.identity.v1"] },
          claims: [...claims, "identity_number"].map((name) => ({
            path: [name],
          })),
        },
      ],
    },
  });
  await expect(verifyRequestObject(token, f.options)).rejects.toHaveProperty(
    "code",
    "REQUEST_CLAIMS_NOT_ALLOWED",
  );
});

test("VC-07_U3_uri_client_id_must_match_signed_request", async () => {
  const f = await fixture();
  const other = "another-verifier";
  const otherUri =
    "openid4vp://?" +
    new URLSearchParams({
      client_id: other,
      request_uri: "https://hospital.test/oid4vp/requests/" + "c".repeat(43),
    }).toString();
  const trusted: RequestTrust = {
    ...f.options.trusted,
    [other]: f.options.trusted[clientId]!,
  };
  await expect(
    fetchRequest(otherUri, {
      ...f.options,
      trusted,
      fetch: () =>
        Promise.resolve(
          new Response(f.token, {
            headers: { "content-type": "application/oauth-authz-req+jwt" },
          }),
        ),
    }),
  ).rejects.toHaveProperty("code", "REQUEST_MALFORMED");
});

test("CONS-03_U3_expiry_and_future_issuance_enforce_thirty_second_skew", async () => {
  const f = await fixture();
  await expect(
    verifyRequestObject(f.token, {
      ...f.options,
      now: new Date(now.getTime() + 331000),
    }),
  ).rejects.toHaveProperty("code", "REQUEST_EXPIRED");
  expect(
    (
      await verifyRequestObject(f.token, {
        ...f.options,
        now: new Date(now.getTime() + 329000),
      })
    ).clientId,
  ).toBe(clientId);
  const iat = Math.floor(now.getTime() / 1000) + 31;
  await expect(
    verifyRequestObject(await f.mint({ iat, exp: iat + 300 }), f.options),
  ).rejects.toHaveProperty("code", "REQUEST_EXPIRED");
});

test("VC-01_U3_fetch_is_credential_free_and_bounded_before_verification", async () => {
  const f = await fixture();
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const result = await fetchRequest(uri, {
    ...f.options,
    fetch: (input, init) => {
      const requested =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      calls.push({ url: requested, init });
      return Promise.resolve(
        new Response(f.token, {
          headers: { "content-type": "application/oauth-authz-req+jwt" },
        }),
      );
    },
  });
  expect(result.claims).toEqual(claims);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(
    "https://hospital.test/oid4vp/requests/" + "c".repeat(43),
  );
  expect(calls[0]!.init).toMatchObject({
    method: "GET",
    redirect: "error",
    credentials: "omit",
  });
  expect(calls[0]!.init?.headers).toEqual({
    accept: "application/oauth-authz-req+jwt",
  });
  expect(calls[0]!.init?.body).toBeUndefined();
});

test.each(["oversized", "redirect"])(
  "VC-11_U3_fetch_refuses_%s",
  async (kind) => {
    const f = await fixture();
    const response = new Response(
      kind === "oversized" ? "x".repeat(8193) : f.token,
      { headers: { "content-type": "application/oauth-authz-req+jwt" } },
    );
    if (kind === "redirect")
      Object.defineProperty(response, "redirected", { value: true });
    await expect(
      fetchRequest(uri, {
        ...f.options,
        fetch: () => Promise.resolve(response),
      }),
    ).rejects.toHaveProperty("code", "REQUEST_MALFORMED");
  },
);

test.each(["REQUEST_URI_REPLAYED", "REQUEST_URI_EXPIRED"])(
  "VC-08_U3_fetch_preserves_only_fixed_%s",
  async (code) => {
    const f = await fixture();
    await expect(
      fetchRequest(uri, {
        ...f.options,
        fetch: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                error: { code, message: "TEST_PRIVATE_MESSAGE" },
              }),
              { status: 410 },
            ),
          ),
      }),
    ).rejects.toHaveProperty("code", code);
  },
);

test.each([
  "https://hospital.test",
  "openid4vp://?client_id=x&request_uri=http%3A%2F%2Fforeign.example%2Frequest",
  "openid4vp://?client_id=x&client_id=y&request_uri=https%3A%2F%2Fhospital.test%2Fr",
  "openid4vp://?client_id=x&request_uri=https%3A%2F%2Fuser%40hospital.test%2Fr",
  "openid4vp://?client_id=x&request_uri=https%3A%2F%2Fhospital.test%2Fr%23fragment",
])("VC-11_U3_refuses_malformed_uri %s", (bad) => {
  expect(() => parseRequestUri(bad)).toThrow("REQUEST_MALFORMED");
});

test("VC-04_U3_unknown_client_is_refused_before_fetch", async () => {
  let calls = 0;
  await expect(
    fetchRequest(uri, {
      trusted: {},
      approvedClaims: claims,
      fetch: () => {
        calls++;
        throw new Error("TEST_PRIVATE_NETWORK");
      },
    }),
  ).rejects.toHaveProperty("code", "REQUEST_UNKNOWN_VERIFIER");
  expect(calls).toBe(0);
});

test.each([
  "https://foreign.test",
  "https://hospital.test:444",
  "http://hospital.test",
])("VC-07_FIX_WALLET_request_uri_is_pinned_before_fetch %s", async (origin) => {
  const f = await fixture();
  const foreignUri =
    "openid4vp://?" +
    new URLSearchParams({
      client_id: clientId,
      request_uri: origin + "/oid4vp/requests/" + "c".repeat(43),
    }).toString();
  let calls = 0;
  await expect(
    fetchRequest(foreignUri, {
      ...f.options,
      fetch: () => {
        calls++;
        return Promise.resolve(
          new Response(f.token, {
            headers: { "content-type": "application/oauth-authz-req+jwt" },
          }),
        );
      },
    }),
  ).rejects.toHaveProperty("code", "REQUEST_MALFORMED");
  expect(calls).toBe(0);
});
