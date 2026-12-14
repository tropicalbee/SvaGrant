import { exportJWK, generateKeyPair, importJWK, jwtVerify } from "jose";
import { expect, test } from "vitest";

import {
  signRequestObject,
  spkiFingerprint,
  type RequestObjectOptions,
} from "../src/request-object.js";

const now = new Date("2026-12-14T00:00:00Z");
const options: RequestObjectOptions = {
  clientId: "demo-hospital",
  responseUri: "https://hospital.test/verifications/presentations",
  nonce: "a".repeat(43),
  state: "b".repeat(43),
  claims: ["full_name", "date_of_birth"],
  policyClaims: ["full_name", "date_of_birth"],
  now,
  expiresAt: new Date(now.getTime() + 900000),
};
const vector = {
  kty: "EC",
  crv: "P-256",
  x: "CixUtJqa0YppTWDtVz3M31kYMeJ2pbhGLDW8l0_b93E",
  y: "8-H8DwsoTHFwC_Eb6ShtlBzF9ubrQqvhWsiAJqsEs_A",
};

test("VC-01_U3_spki_fingerprint_matches_independent_cryptography_vector", async () => {
  // Independently derived with Python cryptography DER SubjectPublicKeyInfo.
  expect(await spkiFingerprint(vector)).toBe(
    "2a7147adc4857dfdbc47d18ae64d8d312ee8727ede48b5755edfe7eb1412bf47",
  );
});

test("VC-01_U3_signs_exact_policy_request_with_bounded_expiry", async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = {
    ...(await exportJWK(pair.privateKey)),
    kid: "test-request",
  };
  const token = await signRequestObject(privateJwk, options);
  const verified = await jwtVerify(
    token,
    await importJWK(await exportJWK(pair.publicKey), "ES256"),
    {
      algorithms: ["ES256"],
      currentDate: now,
      audience: "https://self-issued.me/v2",
      issuer: "demo-hospital",
    },
  );
  expect(verified.protectedHeader).toEqual({
    alg: "ES256",
    typ: "oauth-authz-req+jwt",
    kid: "test-request",
  });
  expect(verified.payload).toEqual({
    iss: "demo-hospital",
    client_id: "demo-hospital",
    aud: "https://self-issued.me/v2",
    response_type: "vp_token",
    response_mode: "direct_post",
    response_uri: options.responseUri,
    nonce: options.nonce,
    state: options.state,
    iat: 1797206400,
    exp: 1797207000,
    dcql_query: {
      credentials: [
        {
          id: "identity",
          format: "dc+sd-jwt",
          meta: { vct_values: ["demo.identity.v1"] },
          claims: [{ path: ["full_name"] }, { path: ["date_of_birth"] }],
        },
      ],
    },
  });
});

test("VC-10_U3_signing_refuses_claims_outside_policy", async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const key = { ...(await exportJWK(pair.privateKey)), kid: "test-request" };
  await expect(
    signRequestObject(key, {
      ...options,
      claims: [...options.claims, "identity_number"],
    }),
  ).rejects.toHaveProperty("code", "REQUEST_CLAIMS_NOT_ALLOWED");
});

test.each([
  { responseUri: "https://user@hospital.test/verifications/presentations" },
  { responseUri: "http://hospital.example/verifications/presentations" },
  {
    responseUri:
      "https://hospital.test/verifications/presentations?token=TEST_PRIVATE_VALUE",
  },
  { state: "TEST_PRIVATE_STATE" },
  { expiresAt: new Date(now.getTime() - 1000) },
])("VC-11_U3_signing_refuses_malformed_request %j", async (extra) => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const key = { ...(await exportJWK(pair.privateKey)), kid: "test-request" };
  await expect(
    signRequestObject(key, { ...options, ...extra }),
  ).rejects.toHaveProperty("code", "REQUEST_MALFORMED");
});
