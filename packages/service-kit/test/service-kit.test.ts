import { randomBytes, randomUUID } from "node:crypto";

import {
  exportJWK,
  generateKeyPair,
  importJWK,
  jwtVerify,
  SignJWT,
  type JWK,
} from "jose";
import { beforeAll, expect, test } from "vitest";

import {
  deriveSubjectRef,
  signReceipt,
  verifyAuthorization,
  type ReceiptFields,
} from "../src/index.js";

const now = new Date("2026-12-04T00:00:00Z");
const second = Math.floor(now.getTime() / 1000);
let privateJwk: JWK;
let publicJwk: JWK;
let otherPrivateJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  privateJwk = { ...(await exportJWK(pair.privateKey)), kid: "KIT-test" };
  publicJwk = await exportJWK(pair.publicKey);
  otherPrivateJwk = await exportJWK(
    (await generateKeyPair("ES256", { extractable: true })).privateKey,
  );
});

function claims(): Record<string, unknown> {
  return {
    aud: "demo-hospital",
    exp: second + 60,
    iat: second,
    idempotency_key: randomUUID(),
    intent_ref: null,
    intent_version: null,
    iss: "svagrant-gateway",
    jti: randomUUID(),
    operation: "book_appointment",
    receipt_ref: randomUUID(),
    service_subject_ref: randomUUID(),
    workflow_id: randomUUID(),
  };
}

async function signed(payload: Record<string, unknown>, key = privateJwk) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "ES256" })
    .sign(await importJWK(key, "ES256"));
}

const verify = (token: unknown, key = publicJwk) =>
  verifyAuthorization(token, key, "demo-hospital", "book_appointment", now);

test.each([false, true])(
  "AUTH-05 KIT-01 authorization returns its bound fields (intent=%s)",
  async (intent) => {
    const payload: Record<string, unknown> = {
      ...claims(),
      intent_ref: intent ? randomUUID() : null,
      intent_version: intent ? 2 : null,
    };
    expect(await verify(await signed(payload))).toEqual({
      idempotencyKey: payload.idempotency_key,
      workflowId: payload.workflow_id,
      operation: "book_appointment",
      receiptRef: payload.receipt_ref,
      serviceSubjectRef: payload.service_subject_ref,
      intentRef: payload.intent_ref,
      intentVersion: payload.intent_version,
      expiresAt: new Date((second + 60) * 1000),
    });
  },
);

test.each([undefined, null, 42, "", "broken", "x".repeat(4097)])(
  "AUTH-06 KIT-02 malformed token input %s is refused",
  async (token) => {
    expect(await verify(token)).toBeUndefined();
  },
);

const refusedClaims: [string, string, unknown][] = [
  ["audience", "aud", "demo-attendant"],
  ["audience array", "aud", ["demo-hospital", "demo-attendant"]],
  ["issuer", "iss", "untrusted-gateway"],
  ["operation", "operation", "issue_attendant_pass"],
  ["expiry", "exp", second],
  ["ttl", "exp", second + 61],
  ["future issue", "iat", second + 6],
  ["nonpositive lifetime", "iat", second + 60],
  ["reversed lifetime", "iat", second + 61],
  ["string expiry", "exp", "tomorrow"],
  ["string issue", "iat", "yesterday"],
  ["jti", "jti", "invalid"],
  ["idempotency key", "idempotency_key", "invalid"],
  ["workflow", "workflow_id", "invalid"],
  ["receipt", "receipt_ref", "invalid"],
  ["subject", "service_subject_ref", "invalid"],
  ["intent ref", "intent_ref", "invalid"],
  ["intent zero", "intent_version", 0],
  ["intent negative", "intent_version", -1],
  ["intent fractional", "intent_version", 1.5],
  ["intent string", "intent_version", "1"],
  ["extra claim", "private_value", "TEST_PRIVATE_UNEXPECTED"],
];
test.each(refusedClaims)(
  "AUTH-06 KIT-03 refuses wrong %s",
  async (_name, field, value) => {
    expect(
      await verify(await signed({ ...claims(), [field]: value })),
    ).toBeUndefined();
  },
);

test.each([
  "aud",
  "exp",
  "iat",
  "idempotency_key",
  "intent_ref",
  "intent_version",
  "iss",
  "jti",
  "operation",
  "receipt_ref",
  "service_subject_ref",
  "workflow_id",
])("AUTH-06 KIT-04 refuses missing %s", async (field) => {
  const payload = claims();
  delete payload[field];
  expect(await verify(await signed(payload))).toBeUndefined();
});

test("ISSUE-055 AUTH-06: issue time 5 s ahead is accepted", async () => {
  const payload: Record<string, unknown> = { ...claims(), iat: second + 5 };
  expect(await verify(await signed(payload))).toMatchObject({
    idempotencyKey: payload.idempotency_key,
    expiresAt: new Date((second + 60) * 1000),
  });
});

test.each([
  ["expiry equal to now", { iat: second - 30, exp: second }],
  ["61 s lifetime issued ahead", { iat: second + 5, exp: second + 66 }],
])("ISSUE-055 AUTH-06: refuses %s", async (_name, times) => {
  expect(await verify(await signed({ ...claims(), ...times }))).toBeUndefined();
});

test("AUTH-06 KIT-05 refuses a different signing key", async () => {
  expect(await verify(await signed(claims(), otherPrivateJwk))).toBeUndefined();
});
test("AUTH-06 KIT-06 refuses an invalid configured public key", async () => {
  expect(
    await verify(await signed(claims()), { kty: "EC", crv: "P-256" }),
  ).toBeUndefined();
});
test("AUTH-06 KIT-07 refuses HS256", async () => {
  const token = await new SignJWT(claims())
    .setProtectedHeader({ alg: "HS256" })
    .sign(randomBytes(32));
  expect(await verify(token)).toBeUndefined();
});
test("AUTH-06 KIT-08 refuses unsigned alg none", async () => {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  expect(
    await verify(`${encode({ alg: "none" })}.${encode(claims())}.`),
  ).toBeUndefined();
});

const receiptFields = (): ReceiptFields => ({
  serviceId: "demo-hospital",
  workflowId: randomUUID(),
  consentRequestId: randomUUID(),
  verificationRequestId: randomUUID(),
  challengeRef: randomUUID(),
  operation: "book_appointment",
  serviceSubjectRef: randomUUID(),
  policyVersion: "1.0.0",
  result: "VERIFIED",
});

function receiptPayload(fields: ReceiptFields, ref: string) {
  return {
    workflow_id: fields.workflowId,
    consent_request_id: fields.consentRequestId,
    verification_request_id: fields.verificationRequestId,
    challenge_ref: fields.challengeRef,
    operation: fields.operation,
    service_subject_ref: fields.serviceSubjectRef,
    policy_version: fields.policyVersion,
    verification_method: "sd_jwt_demo",
    result: fields.result,
    iss: fields.serviceId,
    aud: "svagrant-gateway",
    jti: ref,
    iat: second,
    exp: second + 900,
  };
}

test.each([
  [undefined, "sd_jwt_demo", "credential_demo"],
  ["sd_jwt_demo", "sd_jwt_demo", "credential_demo"],
  ["assisted_manual", "assisted_manual", "assisted_unverified"],
] as const)(
  "CONS-01 KIT-09 modern receipt preserves method %s",
  async (requested, method, assurance) => {
    const fields = {
      ...receiptFields(),
      ...(requested ? { verificationMethod: requested } : {}),
    };
    const signed = await signReceipt(privateJwk, fields, now);
    const { payload, protectedHeader } = await jwtVerify(
      signed.token,
      await importJWK(publicJwk, "ES256"),
      {
        algorithms: ["ES256"],
        issuer: fields.serviceId,
        audience: "svagrant-gateway",
        currentDate: now,
      },
    );
    expect(protectedHeader).toEqual({
      alg: "ES256",
      typ: "svagrant-receipt+jwt",
      kid: "KIT-test",
    });
    expect(payload).toEqual({
      ...receiptPayload(fields, signed.receiptRef),
      verification_method: method,
      assurance_level: assurance,
    });
  },
);

test.each(["VERIFIED", "REJECTED"] as const)(
  "CONS-01 KIT-10 attendant receipt has exact claim bytes (%s)",
  async (result) => {
    const fields = {
      ...receiptFields(),
      serviceId: "demo-attendant",
      operation: "issue_attendant_pass",
      result,
    };
    const signed = await signReceipt(privateJwk, fields, now);
    const { payload, protectedHeader } = await jwtVerify(
      signed.token,
      await importJWK(publicJwk, "ES256"),
      {
        algorithms: ["ES256"],
        issuer: "demo-attendant",
        audience: "svagrant-gateway",
        currentDate: now,
      },
    );
    const expectedHeader = {
      alg: "ES256",
      typ: "svagrant-receipt+jwt",
      kid: "KIT-test",
    };
    const { result: outcome, ...rest } = receiptPayload(
      fields,
      signed.receiptRef,
    );
    const expectedPayload = {
      workflow_id: rest.workflow_id,
      consent_request_id: rest.consent_request_id,
      verification_request_id: rest.verification_request_id,
      challenge_ref: rest.challenge_ref,
      operation: rest.operation,
      service_subject_ref: rest.service_subject_ref,
      policy_version: rest.policy_version,
      verification_method: rest.verification_method,
      assurance_level: "credential_demo",
      result: outcome,
      iss: rest.iss,
      aud: rest.aud,
      jti: rest.jti,
      iat: rest.iat,
      exp: rest.exp,
    };
    expect(protectedHeader).toEqual(expectedHeader);
    expect(payload).toEqual(expectedPayload);
    expect(
      Buffer.from(signed.token.split(".")[0]!, "base64url").toString(),
    ).toBe(JSON.stringify(expectedHeader));
    expect(
      Buffer.from(signed.token.split(".")[1]!, "base64url").toString(),
    ).toBe(JSON.stringify(expectedPayload));
  },
);

test("PRIV-10 KIT-11 subject references isolate service secrets across repeated calls", async () => {
  const hospitalKey = Buffer.alloc(32, 1);
  const attendantKey = Buffer.alloc(32, 2);
  const hospitalRef = await deriveSubjectRef(publicJwk, hospitalKey);
  const attendantRef = await deriveSubjectRef(publicJwk, attendantKey);
  expect(hospitalRef).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(attendantRef).not.toBe(hospitalRef);
  expect(
    await deriveSubjectRef({ ...publicJwk, kid: "ignored" }, hospitalKey),
  ).toBe(hospitalRef);
  expect(await deriveSubjectRef(publicJwk, attendantKey)).toBe(attendantRef);
});
