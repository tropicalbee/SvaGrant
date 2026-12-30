import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { afterEach, expect, test, vi } from "vitest";

import { parsePolicy } from "../src/config.js";
import { deriveSubjectRef } from "../src/subject.js";
import {
  address,
  appointmentReason,
  birthDate,
  department,
  exportedKeyPair,
  fullName,
  issuerId,
  makeHarness,
  mintCredential,
  nowSeconds,
  present,
  sha256,
  type Credential,
} from "./support.js";

type Harness = Awaited<ReturnType<typeof makeHarness>>;
const open: Harness[] = [];
async function harness(options: Parameters<typeof makeHarness>[0] = {}) {
  const created = await makeHarness(options);
  open.push(created);
  return created;
}
afterEach(async () => {
  for (const item of open.splice(0)) await item.app.close();
});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const policyPath =
  "../../policies/demo-attendant/issue_attendant_pass/1.0.0.yaml";
const claimsPayload = (overrides: Record<string, unknown> = {}) => ({
  challenge_ref: randomUUID(),
  consent_request_id: randomUUID(),
  verification_request_id: randomUUID(),
  workflow_id: randomUUID(),
  operation: "issue_attendant_pass",
  policy_version: "1.0.0",
  required_claims: ["full_name", "age_over_18"],
  ...overrides,
});
const invalidRequest = {
  error: { code: "VALIDATION_ERROR", message: "Invalid request." },
};

// Policy

test("parsePolicy reads the real attendant policy file", async () => {
  const text = await readFile(policyPath, "utf8");
  expect(parsePolicy(text)).toEqual({
    version: "1.0.0",
    requiredClaims: ["full_name", "age_over_18"],
  });
});

test("parsePolicy fails closed on another service, another operation, a missing link requirement or bad claims", async () => {
  const text = await readFile(policyPath, "utf8");
  const broken = [
    text.replace("service_id: demo-attendant", "service_id: demo-hospital"),
    text.replace(
      "operation: issue_attendant_pass",
      "operation: book_appointment",
    ),
    text.replace(
      "requires_linked_appointment: true",
      "requires_linked_appointment: false",
    ),
    text.replace(/ {2}requires_linked_appointment: true\r?\n/, ""),
    text.replace("    - age_over_18", "    - full_name"),
    text.replace("version: 1.0.0", "version: latest"),
    text.replace(/ {2}required_claims:[\s\S]*?delegation:/, "delegation:"),
  ];
  for (const candidate of broken) {
    expect(candidate).not.toBe(text);
    expect(() => parsePolicy(candidate)).toThrow("Invalid attendant policy");
  }
});

// Challenges

test("VC-08 (service side): the binding stores only the nonce digest", async () => {
  const h = await harness();
  const challenge = await h.challenge();
  const binding = await h.memory.repository.findBinding(
    challenge.challenge_ref,
  );
  expect(binding?.nonceSha256).toBe(sha256(challenge.nonce));
  expect(binding).not.toHaveProperty("nonce");
  expect(JSON.stringify(binding)).not.toContain(challenge.nonce);
});

test("VC-08 (service side): real verifier configuration is read only after consumption", async () => {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const challenge = await h.challenge();
  const presentation = await present(credential, { nonce: challenge.nonce });
  const issuers = h.config.trustedIssuers;
  let reads = 0;
  Object.defineProperty(h.config, "trustedIssuers", {
    get() {
      expect(h.challenges.isConsumed(challenge.nonce)).toBe(true);
      reads += 1;
      return issuers;
    },
  });
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(response.json()).toEqual({ result: "VERIFIED" });
  expect(reads).toBeGreaterThan(0);
});

test("VC-08 (service side): a presentation without a nonce is refused and consumes nothing", async () => {
  const h = await harness();
  const challenge = await h.challenge();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: "TEST_PRIVATE_MALFORMED",
  });
  expect(response.statusCode).toBe(409);
  expect(response.json()).toEqual({
    error: { code: "NONCE_REPLAY", message: "Challenge is not usable." },
  });
  expect(h.challenges.isConsumed(challenge.nonce)).toBe(false);
  expect(h.sent).toHaveLength(0);
  expect(response.body).not.toContain("TEST_PRIVATE_");
});

test("challenge route refuses a missing or wrong gateway token", async () => {
  const h = await harness();
  for (const headers of [
    {},
    { authorization: "Bearer sgs_" + "A".repeat(43) },
    { authorization: "Bearer " + "A".repeat(43) },
    { authorization: h.token },
    { authorization: `Basic ${h.token}` },
    { authorization: `Bearer ${h.serviceToken}` },
  ]) {
    const response = await h.app.inject({
      method: "POST",
      url: "/verifications/challenges",
      headers,
      payload: claimsPayload(),
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: { code: "UNAUTHENTICATED", message: "Authentication required." },
    });
  }
  expect(h.memory.bindings.size).toBe(0);
});

test("a valid challenge request returns only a nonce, an audience and an expiry", async () => {
  const h = await harness();
  const response = await h.app.inject({
    method: "POST",
    url: "/verifications/challenges",
    headers: h.bearer,
    payload: claimsPayload(),
  });
  expect(response.statusCode).toBe(200);
  const body = response.json<Record<string, string>>();
  expect(Object.keys(body).sort()).toEqual(["audience", "expires_at", "nonce"]);
  expect(body.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(body.audience).toBe("demo-attendant");
  expect(new Date(body.expires_at!).getTime()).toBeGreaterThan(
    nowSeconds * 1000,
  );
});

test("re-sending an unconsumed challenge_ref issues a new nonce and retires the old one", async () => {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const ref = randomUUID();
  const first = await h.challenge({ challenge_ref: ref });
  const second = await h.challenge({ challenge_ref: ref });
  expect(second.nonce).not.toBe(first.nonce);
  const old = await h.submit({
    challenge_ref: ref,
    presentation: await present(credential, { nonce: first.nonce }),
  });
  expect(old.statusCode).toBe(409);
  expect(old.json()).toEqual({
    error: { code: "NONCE_REPLAY", message: "Challenge is not usable." },
  });
  expect(h.challenges.isConsumed(second.nonce)).toBe(false);
  expect(h.sent).toHaveLength(0);
});

test("the newest nonce for a re-sent challenge_ref verifies", async () => {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const ref = randomUUID();
  const first = await h.challenge({ challenge_ref: ref });
  const second = await h.challenge({ challenge_ref: ref });
  expect(first.nonce).not.toBe(second.nonce);
  const ok = await h.submit({
    challenge_ref: ref,
    presentation: await present(credential, { nonce: second.nonce }),
  });
  expect(ok.json()).toEqual({ result: "VERIFIED" });
});

test("a consumed challenge_ref cannot be issued again", async () => {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const ref = randomUUID();
  const challenge = await h.challenge({ challenge_ref: ref });
  await h.submit({
    challenge_ref: ref,
    presentation: await present(credential, { nonce: challenge.nonce }),
  });
  const again = await h.app.inject({
    method: "POST",
    url: "/verifications/challenges",
    headers: h.bearer,
    payload: claimsPayload({ challenge_ref: ref }),
  });
  expect(again.statusCode).toBe(409);
  expect(again.body).not.toContain(challenge.nonce);
});

test("an sgs_ token is refused on every gateway route", async () => {
  const h = await harness();
  const headers = { authorization: `Bearer ${h.serviceToken}` };
  const calls = [
    h.app.inject({
      method: "POST",
      url: "/operations/execute",
      headers,
      payload: { authorization: "a.b.c" },
    }),
    h.app.inject({
      method: "GET",
      url: `/operations/status?idempotency_key=${randomUUID()}`,
      headers,
    }),
  ];
  for (const response of await Promise.all(calls))
    expect(response.statusCode).toBe(401);
});

test("challenge claims that differ from the policy are 422 and echo nothing", async () => {
  const h = await harness();
  const cases: Record<string, unknown>[] = [
    { required_claims: ["full_name", "age_over_18", "date_of_birth"] },
    { required_claims: ["full_name"] },
    { required_claims: ["full_name", "full_name"] },
    { required_claims: ["full_name", "residential_address"] },
    { required_claims: ["age_over_18", "department"] },
    { operation: "book_appointment" },
    { policy_version: "2.0.0" },
    { workflow_id: "not-a-uuid TEST_PRIVATE_ECHO" },
    { challenge_ref: "not-a-uuid TEST_PRIVATE_ECHO" },
    { extra_field: "TEST_PRIVATE_ECHO" },
  ];
  for (const overrides of cases) {
    const response = await h.app.inject({
      method: "POST",
      url: "/verifications/challenges",
      headers: h.bearer,
      payload: claimsPayload(overrides),
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual(invalidRequest);
    expect(response.body).not.toContain("TEST_PRIVATE_ECHO");
  }
  expect(h.memory.bindings.size).toBe(0);
});

test("a missing challenge body field is 422", async () => {
  const h = await harness();
  const response = await h.app.inject({
    method: "POST",
    url: "/verifications/challenges",
    headers: h.bearer,
    payload: { operation: "issue_attendant_pass" },
  });
  expect(response.statusCode).toBe(422);
});

// ISSUE-046: the gateway says when the consent ends.

const at = (seconds: number) =>
  new Date((nowSeconds + seconds) * 1000).toISOString();

function ask(h: Harness, extra: Record<string, unknown> = {}) {
  return h.app.inject({
    method: "POST",
    url: "/verifications/challenges",
    headers: h.bearer,
    payload: claimsPayload(extra),
  });
}

test("ISSUE-046 CONS-03: expires_at caps the challenge, never extends it", async () => {
  const h = await harness();
  for (const [limit, expected] of [
    [at(60), at(60)],
    [at(900), at(300)],
    // Microseconds are cut, never rounded up past the consent.
    [
      at(60).replace(".000Z", ".123999+00:00"),
      at(60).replace(".000Z", ".123Z"),
    ],
    [undefined, at(300)],
  ]) {
    const response = await ask(h, limit ? { expires_at: limit } : {});
    expect(response.statusCode).toBe(200);
    expect(response.json<{ expires_at: string }>().expires_at).toBe(expected);
  }
});

test("ISSUE-046 CONS-03: a past or unreadable expires_at is 422 and nothing is issued", async () => {
  const h = await harness();
  const issue = vi.spyOn(h.challenges, "issue");
  for (const expires_at of [
    at(0),
    at(-1),
    "tomorrow",
    "2999-13-01T00:00:00Z",
    "2999-12-31T23:59:60Z",
    at(60).replace("Z", ""),
    at(60).replace(".000Z", `.${"0".repeat(40)}Z`),
    4_000_000_000,
    null,
  ]) {
    const response = await ask(h, { expires_at });
    expect(response.statusCode, String(expires_at)).toBe(422);
    expect(response.json()).toEqual({
      error: { code: "VALIDATION_ERROR", message: "Invalid request." },
    });
  }
  expect(issue).not.toHaveBeenCalled();
  expect(h.memory.bindings.size).toBe(0);
});

// Presentations

async function verified() {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const challenge = await h.challenge();
  const presentation = await present(credential, { nonce: challenge.nonce });
  return { h, credential, challenge, presentation };
}

function sentReceipt(h: Harness, index = 0): string {
  const request = h.sent[index]!;
  return (JSON.parse(request.init.body as string) as { receipt: string })
    .receipt;
}

test("VC-01 (service side): a valid presentation is VERIFIED and a signed ADR-021 receipt reaches the gateway", async () => {
  const { h, challenge, presentation } = await verified();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ result: "VERIFIED" });
  expect(h.sent).toHaveLength(1);
  const request = h.sent[0]!;
  expect(request.url).toBe(h.config.gatewayReceiptUrl);
  expect(request.init.method).toBe("POST");
  expect(request.init.redirect).toBe("error");
  expect((request.init.headers as Record<string, string>).authorization).toBe(
    `Bearer ${h.serviceToken}`,
  );
  const token = sentReceipt(h);
  const header = decodeProtectedHeader(token);
  expect(header.alg).toBe("ES256");
  expect(header.typ).toBe("svagrant-receipt+jwt");
  const { payload } = await jwtVerify(
    token,
    await importJWK(h.receiptKey.pub, "ES256"),
    {
      algorithms: ["ES256"],
      issuer: "demo-attendant",
      audience: "svagrant-gateway",
      currentDate: new Date(nowSeconds * 1000),
    },
  );
  expect(Object.keys(payload).sort()).toEqual(
    [
      "assurance_level",
      "aud",
      "challenge_ref",
      "consent_request_id",
      "exp",
      "iat",
      "iss",
      "jti",
      "operation",
      "policy_version",
      "result",
      "service_subject_ref",
      "verification_method",
      "verification_request_id",
      "workflow_id",
    ].sort(),
  );
  expect(payload.result).toBe("VERIFIED");
  expect(payload.challenge_ref).toBe(challenge.challenge_ref);
  expect(payload.operation).toBe("issue_attendant_pass");
  expect(payload.policy_version).toBe("1.0.0");
  expect(payload.verification_method).toBe("sd_jwt_demo");
  expect(payload.assurance_level).toBe("credential_demo");
  expect(payload.jti).toMatch(uuid);
  expect(payload.service_subject_ref).toMatch(uuid);
  expect(payload.exp! - payload.iat!).toBe(900);
  expect(payload.iat).toBe(nowSeconds);
  const binding = (await h.memory.repository.findBinding(
    challenge.challenge_ref,
  ))!;
  expect(payload.workflow_id).toBe(binding.workflowId);
  expect(payload.consent_request_id).toBe(binding.consentRequestId);
  expect(payload.verification_request_id).toBe(binding.verificationRequestId);
  const stored = (await h.memory.repository.findReceipt(payload.jti!))!;
  expect(stored).toEqual({
    receiptRef: payload.jti,
    serviceSubjectRef: payload.service_subject_ref,
    workflowId: binding.workflowId,
    operation: "issue_attendant_pass",
    result: "VERIFIED",
  });
});

test("VC-08 (service side): a replayed challenge_ref is NONCE_REPLAY and sends no second receipt", async () => {
  const { h, challenge, presentation } = await verified();
  const first = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(first.statusCode).toBe(200);
  const replay = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(replay.statusCode).toBe(409);
  expect(replay.json()).toEqual({
    error: { code: "NONCE_REPLAY", message: "Challenge is not usable." },
  });
  expect(h.sent).toHaveLength(1);
});

test("VC-08 (service side): two concurrent submissions of one challenge verify exactly once", async () => {
  const { h, challenge, presentation } = await verified();
  const results = await Promise.all([
    h.submit({ challenge_ref: challenge.challenge_ref, presentation }),
    h.submit({ challenge_ref: challenge.challenge_ref, presentation }),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(h.sent).toHaveLength(1);
});

test("ADR-013: the challenge is consumed before verification, so a rejected attempt cannot be retried", async () => {
  const { h, credential, challenge } = await verified();
  const bad = await present(credential, {
    nonce: challenge.nonce,
    audience: "urn:svagrant:other",
  });
  const first = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: bad,
  });
  expect(first.json()).toEqual({ result: "REJECTED" });
  const good = await present(credential, { nonce: challenge.nonce });
  const second = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: good,
  });
  expect(second.statusCode).toBe(409);
  expect(second.json<{ error: { code: string } }>().error.code).toBe(
    "NONCE_REPLAY",
  );
});

async function rejectedFor(
  options: Parameters<typeof present>[1] extends infer T
    ? Partial<Omit<NonNullable<T>, "nonce">> & { nonce?: string }
    : never,
) {
  const { h, credential, challenge } = await verified();
  const presentation = await present(credential, {
    nonce: challenge.nonce,
    ...options,
  });
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  return { h, challenge, response };
}

test("VC-07 (service side): a presentation for another audience is REJECTED with a REJECTED receipt", async () => {
  const { h, challenge, response } = await rejectedFor({
    audience: "demo-hospital",
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ result: "REJECTED" });
  const { payload } = await jwtVerify(
    sentReceipt(h),
    await importJWK(h.receiptKey.pub, "ES256"),
    { currentDate: new Date(nowSeconds * 1000) },
  );
  expect(payload.result).toBe("REJECTED");
  expect(payload.challenge_ref).toBe(challenge.challenge_ref);
});

test("VC-08 (service side): a presentation bound to a wrong nonce is NONCE_REPLAY and consumes nothing", async () => {
  const { h, challenge, response } = await rejectedFor({
    nonce: "wrong-nonce",
  });
  expect(response.statusCode).toBe(409);
  expect(response.json()).toEqual({
    error: { code: "NONCE_REPLAY", message: "Challenge is not usable." },
  });
  expect(h.challenges.isConsumed(challenge.nonce)).toBe(false);
  expect(h.sent).toHaveLength(0);
});

test("VC-10 (service side): extra disclosed claims are REJECTED", async () => {
  const { h, response } = await rejectedFor({
    claims: ["full_name", "age_over_18", "date_of_birth"],
  });
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(h.sent).toHaveLength(1);
});

test("VC-09 (service side): a missing required claim is REJECTED", async () => {
  const { response } = await rejectedFor({ claims: ["full_name"] });
  expect(response.json()).toEqual({ result: "REJECTED" });
});

test("VC-04 (service side): an untrusted issuer is REJECTED", async () => {
  const credential = await mintCredential();
  const other = await mintCredential();
  const h = await harness({ issuer: other });
  const challenge = await h.challenge();
  const presentation = await present(credential, { nonce: challenge.nonce });
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(issuerId).toBe("https://issuer.synthetic.test");
});

test("a malformed presentation carrying the right nonce is REJECTED, not an error", async () => {
  const { h, challenge, presentation } = await verified();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: `TEST_PRIVATE_garbage~${presentation.split("~").at(-1)}`,
  });
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(response.body).not.toContain("TEST_PRIVATE_");
});

test("ISSUE-012 VC-08 (service side): a caller without the nonce cannot burn the challenge", async () => {
  const { h, credential, challenge, presentation } = await verified();
  const consume = vi.spyOn(h.challenges, "consumeHash");
  const mark = vi.spyOn(h.memory.repository, "markBindingConsumed");
  const record = vi.spyOn(h.memory.repository, "recordReceipt");
  for (const forged of [
    "TEST_PRIVATE_not-a-jwt",
    await present(credential, { nonce: "x".repeat(43) }),
  ]) {
    const response = await h.submit({
      challenge_ref: challenge.challenge_ref,
      presentation: forged,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: { code: "NONCE_REPLAY", message: "Challenge is not usable." },
    });
  }
  expect(consume).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
  expect(h.sent).toHaveLength(0);
  expect(h.statusFetches).toEqual([]);
  const genuine = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(genuine.statusCode).toBe(200);
  expect(genuine.json()).toEqual({ result: "VERIFIED" });
});

test("ISSUE-012 VC-08 (service side): the right nonce with a broken holder signature still burns the challenge", async () => {
  const { h, challenge, presentation } = await verified();
  const parts = presentation.split("~");
  const [header, payload, signature] = parts.at(-1)!.split(".");
  const flipped = (signature![0] === "A" ? "B" : "A") + signature!.slice(1);
  const first = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: [
      ...parts.slice(0, -1),
      `${header}.${payload}.${flipped}`,
    ].join("~"),
  });
  expect(first.json()).toEqual({ result: "REJECTED" });
  expect(h.challenges.isConsumed(challenge.nonce)).toBe(true);
  expect(h.sent).toHaveLength(1);
  const second = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(second.statusCode).toBe(409);
  expect(second.json()).toEqual({
    error: { code: "NONCE_REPLAY", message: "Challenge is not usable." },
  });
});

test("an unknown or malformed challenge_ref is NONCE_REPLAY or 422 and sends nothing", async () => {
  const { h, presentation } = await verified();
  const unknown = await h.submit({ challenge_ref: randomUUID(), presentation });
  expect(unknown.statusCode).toBe(409);
  const malformed = await h.submit({ challenge_ref: "x", presentation });
  expect(malformed.statusCode).toBe(422);
  const extra = await h.submit({
    challenge_ref: randomUUID(),
    presentation,
    holder: "TEST_PRIVATE_ECHO",
  });
  expect(extra.statusCode).toBe(422);
  expect(extra.body).not.toContain("TEST_PRIVATE_ECHO");
  expect(h.sent).toHaveLength(0);
});

test("a gateway failure after verification is a 502 with a fixed body", async () => {
  const { h, challenge, presentation } = await verified();
  h.setGatewayStatus(500);
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(response.statusCode).toBe(502);
  expect(response.json()).toEqual({
    error: {
      code: "RECEIPT_DELIVERY_FAILED",
      message: "Receipt could not be delivered.",
    },
  });
});

// ISSUE-057: a lost receipt is sent again

const lost = () => Promise.reject(new TypeError("fetch failed"));
const conflict = () =>
  Promise.resolve(
    new Response(JSON.stringify({ error: { code: "CONFLICT" } }), {
      status: 409,
    }),
  );

test("ISSUE-057 a receipt lost once still completes the verification", async () => {
  const { h, challenge, presentation } = await verified();
  h.queueGateway(lost);
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ result: "VERIFIED" });
  expect(h.sent).toHaveLength(2);
  expect(sentReceipt(h, 1)).toBe(sentReceipt(h, 0));
  expect(h.memory.receipts.size).toBe(1);
});

test("ISSUE-065 a lost answer followed by CONFLICT is not delivered", async () => {
  const { h, challenge, presentation } = await verified();
  h.queueGateway(lost, conflict);
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(response.statusCode).toBe(502);
  expect(response.json<{ error: { code: string } }>().error.code).toBe(
    "RECEIPT_DELIVERY_FAILED",
  );
  expect(h.sent).toHaveLength(2);
});

test("ISSUE-057 VC-08: a failed delivery does not reopen the challenge", async () => {
  const { h, challenge, presentation } = await verified();
  h.queueGateway(lost, lost, lost);
  const body = { challenge_ref: challenge.challenge_ref, presentation };
  expect((await h.submit(body)).statusCode).toBe(502);
  expect(h.sent).toHaveLength(3);
  const again = await h.submit(body);
  expect(again.statusCode).toBe(409);
  expect(again.json<{ error: { code: string } }>().error.code).toBe(
    "NONCE_REPLAY",
  );
  expect(h.sent).toHaveLength(3);
});

async function subjectRefOf(h: Harness, credential: Credential) {
  const challenge = await h.challenge();
  await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: await present(credential, { nonce: challenge.nonce }),
  });
  const payload = JSON.parse(
    Buffer.from(
      sentReceipt(h, h.sent.length - 1).split(".")[1]!,
      "base64url",
    ).toString(),
  ) as { service_subject_ref: string };
  return payload.service_subject_ref;
}

test("service_subject_ref is stable for one holder across verifications and differs for another holder", async () => {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const first = await subjectRefOf(h, credential);
  const second = await subjectRefOf(h, credential);
  expect(first).toBe(second);
  const other = await mintCredential();
  const h2 = await harness({ issuer: other });
  expect(await subjectRefOf(h2, other)).not.toBe(first);
});

test("service_subject_ref for the same holder differs under another service's subject key", async () => {
  const credential = await mintCredential();
  const attendant = await harness({
    issuer: credential,
    subjectKey: randomBytes(32),
  });
  const hospitalLike = await harness({
    issuer: credential,
    subjectKey: randomBytes(32),
  });
  expect(await subjectRefOf(attendant, credential)).not.toBe(
    await subjectRefOf(hospitalLike, credential),
  );
});

test("deriveSubjectRef is a stable UUID per key and holder and ignores extra holder fields", async () => {
  const credential = await mintCredential();
  const holder = { ...credential.holder.publicKey };
  const key = randomBytes(32);
  const ref = await deriveSubjectRef(holder, key);
  expect(ref).toMatch(uuid);
  expect(await deriveSubjectRef({ ...holder, kid: "other" }, key)).toBe(ref);
  expect(await deriveSubjectRef(holder, randomBytes(32))).not.toBe(ref);
});

// Execution

async function linkedReceipt(h: Harness) {
  const receipt = await h.seedReceipt();
  const appointmentRef = randomUUID();
  await h.memory.repository.linkAppointment(receipt.workflowId, appointmentRef);
  return { receipt, appointmentRef };
}

test("AUTH-05 (service side): a valid authorization with a linked appointment issues one pass", async () => {
  const h = await harness();
  const { receipt, appointmentRef } = await linkedReceipt(h);
  const { jwt, idempotencyKey } = await h.authorization(receipt);
  const response = await h.execute(jwt);
  expect(response.statusCode).toBe(200);
  const body = response.json<{
    status: string;
    service_result_ref: string;
    pass_code: string;
  }>();
  expect(body.status).toBe("SUCCEEDED");
  expect(body.service_result_ref).toMatch(uuid);
  expect(h.memory.passes.size).toBe(1);
  expect(h.memory.passes.get(idempotencyKey)).toEqual({
    passRef: body.service_result_ref,
    idempotencyKey,
    workflowId: receipt.workflowId,
    receiptRef: receipt.receiptRef,
    serviceSubjectRef: receipt.serviceSubjectRef,
    appointmentRef,
    status: "ISSUED",
  });
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${idempotencyKey}`,
    headers: h.bearer,
  });
  expect(status.json()).toEqual({
    status: "SUCCEEDED",
    service_result_ref: body.service_result_ref,
    pass_code: body.pass_code,
  });
});

test("AUTH-05 (service side): the same idempotency key twice gives one pass and the same result", async () => {
  const h = await harness();
  const { receipt } = await linkedReceipt(h);
  const { jwt } = await h.authorization(receipt);
  const first = await h.execute(jwt);
  const second = await h.execute(jwt);
  expect(second.json()).toEqual(first.json());
  expect(h.memory.passes.size).toBe(1);
});

test("AUTH-12 (service side): two concurrent calls with one key give one pass", async () => {
  const h = await harness();
  const { receipt } = await linkedReceipt(h);
  const { jwt } = await h.authorization(receipt);
  const [a, b] = await Promise.all([h.execute(jwt), h.execute(jwt)]);
  expect(a.statusCode).toBe(200);
  expect(b.json()).toEqual(a.json());
  expect(h.memory.passes.size).toBe(1);
});

test("no linked appointment gives FAILED APPOINTMENT_NOT_LINKED and no pass", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const { jwt, idempotencyKey } = await h.authorization(receipt);
  const response = await h.execute(jwt);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    status: "FAILED",
    code: "APPOINTMENT_NOT_LINKED",
  });
  expect(h.memory.passes.size).toBe(0);
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${idempotencyKey}`,
    headers: h.bearer,
  });
  expect(status.json()).toEqual({
    status: "FAILED",
    code: "APPOINTMENT_NOT_LINKED",
  });
});

test("a key that failed with APPOINTMENT_NOT_LINKED stays FAILED after linking, and a new key then succeeds", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const failed = await h.authorization(receipt);
  const notLinked = {
    status: "FAILED",
    code: "APPOINTMENT_NOT_LINKED",
  };
  expect((await h.execute(failed.jwt)).json()).toEqual(notLinked);
  await h.memory.repository.linkAppointment(receipt.workflowId, randomUUID());
  expect((await h.execute(failed.jwt)).json()).toEqual(notLinked);
  expect(h.memory.passes.size).toBe(0);
  const fresh = await h.authorization(receipt);
  const issued = await h.execute(fresh.jwt);
  expect(issued.json<{ status: string }>().status).toBe("SUCCEEDED");
  expect(h.memory.passes.size).toBe(1);
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${failed.idempotencyKey}`,
    headers: h.bearer,
  });
  expect(status.json()).toEqual(notLinked);
});

test("an appointment linked to another workflow does not issue a pass", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  await h.memory.repository.linkAppointment(randomUUID(), randomUUID());
  const response = await h.execute((await h.authorization(receipt)).jwt);
  expect(response.json()).toEqual({
    status: "FAILED",
    code: "APPOINTMENT_NOT_LINKED",
  });
  expect(h.memory.passes.size).toBe(0);
});

test("a new idempotency key for the same appointment is a separate pass tied to the same reference", async () => {
  const h = await harness();
  const { receipt, appointmentRef } = await linkedReceipt(h);
  const first = await h.execute((await h.authorization(receipt)).jwt);
  const second = await h.execute((await h.authorization(receipt)).jwt);
  type Outcome = { service_result_ref: string };
  expect(first.json<Outcome>().service_result_ref).not.toBe(
    second.json<Outcome>().service_result_ref,
  );
  expect(h.memory.passes.size).toBe(2);
  for (const pass of h.memory.passes.values())
    expect(pass.appointmentRef).toBe(appointmentRef);
});

test("execute refuses a missing or wrong bearer token and issues nothing", async () => {
  const h = await harness();
  const { receipt } = await linkedReceipt(h);
  const { jwt } = await h.authorization(receipt);
  const missing = await h.execute(jwt, false);
  expect(missing.statusCode).toBe(401);
  const wrong = await h.app.inject({
    method: "POST",
    url: "/operations/execute",
    headers: { authorization: "Bearer sgs_" + "B".repeat(43) },
    payload: { authorization: jwt },
  });
  expect(wrong.statusCode).toBe(401);
  expect(h.memory.passes.size).toBe(0);
});

async function refused(
  build: (
    h: Harness,
    receipt: Awaited<ReturnType<Harness["seedReceipt"]>>,
  ) => Promise<string>,
) {
  const h = await harness();
  const { receipt } = await linkedReceipt(h);
  const response = await h.execute(await build(h, receipt));
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({
    error: {
      code: "INVALID_AUTHORIZATION",
      message: "Operation authorization refused.",
    },
  });
  expect(h.memory.passes.size).toBe(0);
}

test("AUTH-06 (service side): an authorization for the hospital is refused", () =>
  refused(
    async (h, r) =>
      (await h.authorization(r, { audience: "demo-hospital" })).jwt,
  ));

test("AUTH-06 (service side): a multi-audience authorization is refused", () =>
  refused(
    async (h, receipt) =>
      (
        await h.authorization(receipt, {
          audience: ["demo-hospital", "demo-attendant"],
        })
      ).jwt,
  ));

test("an authorization from another issuer is refused", () =>
  refused(
    async (h, r) => (await h.authorization(r, { issuer: "evil-gateway" })).jwt,
  ));

test("an expired authorization is refused", () =>
  refused(
    async (h, r) =>
      (
        await h.authorization(r, {
          issuedAt: nowSeconds - 120,
          expiresAt: nowSeconds - 60,
        })
      ).jwt,
  ));

test("an authorization living longer than 60 seconds is refused", () =>
  refused(
    async (h, r) =>
      (await h.authorization(r, { expiresAt: nowSeconds + 61 })).jwt,
  ));

test("an authorization signed with HS256 is refused", () =>
  refused(
    async (h, r) => (await h.authorization(r, { algorithm: "HS256" })).jwt,
  ));

test("an unsigned alg none authorization is refused", () =>
  refused(
    async (h, r) => (await h.authorization(r, { algorithm: "none" })).jwt,
  ));

test("an authorization signed by another key is refused", async () => {
  const other = await exportedKeyPair("gateway-test");
  await refused(
    async (h, r) => (await h.authorization(r, { signWith: other.priv })).jwt,
  );
});

test("an authorization with an extra claim is refused", () =>
  refused(
    async (h, r) => (await h.authorization(r, { claims: { admin: true } })).jwt,
  ));

test("an authorization missing a claim is refused", () =>
  refused(
    async (h, r) =>
      (await h.authorization(r, { remove: ["service_subject_ref"] })).jwt,
  ));

test("AUTH-07 (service side): an authorization for another operation is refused", () =>
  refused(
    async (h, r) =>
      (
        await h.authorization(r, {
          claims: { operation: "book_appointment" },
        })
      ).jwt,
  ));

test("a receipt_ref this attendant never issued, such as a hospital receipt, is refused", () =>
  refused(
    async (h, r) =>
      (await h.authorization(r, { claims: { receipt_ref: randomUUID() } })).jwt,
  ));

test("a receipt recorded for another operation cannot authorize a pass", async () => {
  const h = await harness();
  const receipt = {
    ...(await h.seedReceipt()),
    receiptRef: randomUUID(),
    operation: "book_appointment",
  };
  await h.memory.repository.recordReceipt(receipt);
  await h.memory.repository.linkAppointment(receipt.workflowId, randomUUID());
  const response = await h.execute((await h.authorization(receipt)).jwt);
  expect(response.statusCode).toBe(403);
  expect(h.memory.passes.size).toBe(0);
});

test("a service_subject_ref that does not match the receipt is refused", () =>
  refused(
    async (h, r) =>
      (
        await h.authorization(r, {
          claims: { service_subject_ref: randomUUID() },
        })
      ).jwt,
  ));

test("a workflow that does not match the receipt is refused", () =>
  refused(
    async (h, r) =>
      (await h.authorization(r, { claims: { workflow_id: randomUUID() } })).jwt,
  ));

test("a REJECTED receipt cannot authorize a pass", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt("REJECTED");
  await h.memory.repository.linkAppointment(receipt.workflowId, randomUUID());
  const response = await h.execute((await h.authorization(receipt)).jwt);
  expect(response.statusCode).toBe(403);
  expect(h.memory.passes.size).toBe(0);
});

test("a garbage authorization or body shape is refused with no pass", async () => {
  const h = await harness();
  for (const payload of [
    { authorization: "not-a-jwt" },
    { authorization: "" },
    { authorization: "a.b.c" },
    {},
    { authorization: "x", extra: "TEST_PRIVATE_ECHO" },
  ]) {
    const response = await h.app.inject({
      method: "POST",
      url: "/operations/execute",
      headers: h.bearer,
      payload,
    });
    expect([403, 422]).toContain(response.statusCode);
    expect(response.body).not.toContain("TEST_PRIVATE_ECHO");
  }
  expect(h.memory.passes.size).toBe(0);
});

// Status

test("ISSUE-056 status is NOT_RECORDED for a key with no record and needs the bearer token", async () => {
  const h = await harness();
  const key = randomUUID();
  const unknown = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${key}`,
    headers: h.bearer,
  });
  expect(unknown.statusCode).toBe(200);
  expect(unknown.json()).toEqual({ status: "NOT_RECORDED" });
  const anonymous = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${key}`,
  });
  expect(anonymous.statusCode).toBe(401);
  const malformed = await h.app.inject({
    method: "GET",
    url: "/operations/status?idempotency_key=nope",
    headers: h.bearer,
  });
  expect(malformed.statusCode).toBe(422);
  const extra = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${key}&x=1`,
    headers: h.bearer,
  });
  expect(extra.statusCode).toBe(422);
});

test("unknown routes get the fixed not-found body", async () => {
  const h = await harness();
  const response = await h.app.inject({ method: "GET", url: "/nope" });
  expect(response.statusCode).toBe(404);
  expect(response.json()).toEqual({
    error: { code: "NOT_FOUND", message: "Not found." },
  });
});

// Late bookings (ADR-047)

test.each([
  ["at", 60_000, 403, 0],
  ["just before", 59_999, 200, 1],
] as const)(
  "ISSUE-056 AUTH-12: a pass that reaches storage %s the authorization's expiry answers accordingly",
  async (_name, delay, status, passes) => {
    let current = new Date(nowSeconds * 1000);
    const h = await harness({ now: () => current });
    const { receipt } = await linkedReceipt(h);
    const { jwt } = await h.authorization(receipt);
    const issuePass = h.memory.repository.issuePass.bind(h.memory.repository);
    h.memory.repository.issuePass = (input) => {
      current = new Date(nowSeconds * 1000 + delay);
      return issuePass(input);
    };
    const response = await h.execute(jwt);
    expect(response.statusCode).toBe(status);
    if (status === 403)
      expect(response.json()).toEqual({
        error: {
          code: "INVALID_AUTHORIZATION",
          message: "Operation authorization refused.",
        },
      });
    expect(h.memory.passes.size).toBe(passes);
    expect(h.memory.operations.size).toBe(passes);
  },
);

test("ISSUE-056 AUTH-05: a replay whose authorization expires before storage still returns the first pass", async () => {
  let current = new Date(nowSeconds * 1000);
  const h = await harness({ now: () => current });
  const { receipt } = await linkedReceipt(h);
  const { jwt } = await h.authorization(receipt);
  const first = await h.execute(jwt);
  const issuePass = h.memory.repository.issuePass.bind(h.memory.repository);
  h.memory.repository.issuePass = (input) => {
    current = new Date(nowSeconds * 1000 + 61_000);
    return issuePass(input);
  };
  const replay = await h.execute(jwt);
  expect(replay.statusCode).toBe(200);
  expect(replay.json()).toEqual(first.json());
  expect(h.memory.passes.size).toBe(1);
});

// PRIV-10

test("PRIV-10: a challenge request asking for the department or any patient claim is refused and echoes nothing", async () => {
  const h = await harness();
  const asked = [
    ["full_name", "age_over_18", "department"],
    ["full_name", "age_over_18", "appointment_reason"],
    ["department"],
    ["full_name", "date_of_birth", "residential_address"],
    ["full_name", "age_over_18", `TEST_PRIVATE_ECHO ${department}`],
  ];
  for (const requiredClaimsAsked of asked) {
    const response = await h.app.inject({
      method: "POST",
      url: "/verifications/challenges",
      headers: h.bearer,
      payload: claimsPayload({ required_claims: requiredClaimsAsked }),
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual(invalidRequest);
    expect(response.body).not.toContain("TEST_PRIVATE_");
    expect(response.body).not.toContain("department");
  }
  expect(h.memory.bindings.size).toBe(0);
});

test("PRIV-10: a presentation that discloses a department is REJECTED", async () => {
  const { h, response } = await rejectedFor({
    claims: ["full_name", "age_over_18", "department"],
  });
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(response.body).not.toContain(department);
  expect(h.sent).toHaveLength(1);
  expect(h.memory.passes.size).toBe(0);
});

test("PRIV-10: a full run leaves no claim value, department or fixture marker in any row, log or response", async () => {
  const { h, challenge, presentation } = await verified();
  const submitted = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(submitted.json()).toEqual({ result: "VERIFIED" });
  const token = sentReceipt(h);
  const receiptPayload = Buffer.from(
    token.split(".")[1]!,
    "base64url",
  ).toString();
  const binding = (await h.memory.repository.findBinding(
    challenge.challenge_ref,
  ))!;
  const stored = (await h.memory.repository.findReceipt(
    (JSON.parse(receiptPayload) as { jti: string }).jti,
  ))!;
  await h.memory.repository.linkAppointment(binding.workflowId, randomUUID());
  const idempotencyKey = randomUUID();
  const { jwt } = await h.authorization(stored, {
    claims: { idempotency_key: idempotencyKey },
  });
  const executed = await h.execute(jwt);
  expect(executed.json<{ status: string }>().status).toBe("SUCCEEDED");
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${idempotencyKey}`,
    headers: h.bearer,
  });
  const rows = [
    ...h.memory.bindings.values(),
    ...h.memory.receipts.values(),
    ...h.memory.links.entries(),
    ...h.memory.passes.values(),
  ];
  const everything = [
    JSON.stringify({
      audience: challenge.audience,
      expires_at: challenge.expires_at,
    }),
    submitted.body,
    token,
    receiptPayload,
    h.sent.map((request) => request.init.body as string).join("\n"),
    executed.body,
    status.body,
    JSON.stringify(rows),
    h.logs.join(""),
  ].join("\n");
  for (const marker of [
    fullName,
    birthDate,
    address,
    department,
    appointmentReason,
    "TEST_PRIVATE_",
    "Cardiology",
  ])
    expect(everything).not.toContain(marker);
  expect(everything).not.toContain(challenge.nonce);
  const pass = h.memory.passes.get(idempotencyKey)!;
  expect(Object.keys(pass).sort()).toEqual([
    "appointmentRef",
    "idempotencyKey",
    "passRef",
    "receiptRef",
    "serviceSubjectRef",
    "status",
    "workflowId",
  ]);
  expect(Object.keys(stored).sort()).toEqual([
    "operation",
    "receiptRef",
    "result",
    "serviceSubjectRef",
    "workflowId",
  ]);
});

// Appointment link route (P3-INVITE)

function link(h: Harness, payload: unknown, headers: Record<string, string>) {
  return h.app.inject({
    method: "POST",
    url: "/appointments/links",
    headers,
    payload: payload as Record<string, unknown>,
  });
}

test("P3-INVITE link route refuses a missing, wrong or non-gateway token and stores nothing", async () => {
  const h = await harness();
  const payload = { workflow_id: randomUUID(), appointment_ref: randomUUID() };
  const missing = await link(h, payload, {});
  const wrong = await link(h, payload, {
    authorization: "Bearer sgg_" + "B".repeat(43),
  });
  const service = await link(h, payload, {
    authorization: `Bearer ${h.serviceToken}`,
  });
  expect([missing.statusCode, wrong.statusCode, service.statusCode]).toEqual([
    401, 401, 401,
  ]);
  expect(h.memory.links.size).toBe(0);
});

test("P3-INVITE a valid link is stored and the execute route then finds it", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const appointmentRef = randomUUID();
  const reply = await link(
    h,
    { workflow_id: receipt.workflowId, appointment_ref: appointmentRef },
    h.bearer,
  );
  expect(reply.statusCode).toBe(200);
  expect(reply.json()).toEqual({ status: "LINKED" });
  expect(h.memory.links.get(receipt.workflowId)).toBe(appointmentRef);
  const { jwt } = await h.authorization(receipt);
  const executed = await h.execute(jwt);
  expect(executed.json<{ status: string }>().status).toBe("SUCCEEDED");
  expect([...h.memory.passes.values()][0]?.appointmentRef).toBe(appointmentRef);
});

test("P3-INVITE the same pair twice is 200 and a different reference is 409 and changes nothing", async () => {
  const h = await harness();
  const payload = { workflow_id: randomUUID(), appointment_ref: randomUUID() };
  expect((await link(h, payload, h.bearer)).statusCode).toBe(200);
  expect((await link(h, payload, h.bearer)).statusCode).toBe(200);
  const other = await link(
    h,
    { workflow_id: payload.workflow_id, appointment_ref: randomUUID() },
    h.bearer,
  );
  expect(other.statusCode).toBe(409);
  expect(other.json()).toEqual({
    error: { code: "CONFLICT", message: "Conflict." },
  });
  expect(h.memory.links.get(payload.workflow_id)).toBe(payload.appointment_ref);
  expect(h.memory.links.size).toBe(1);
});

test("P3-INVITE PRIV-10 the link route rejects any extra patient field or non-UUID value and stores nothing", async () => {
  const h = await harness();
  const good = { workflow_id: randomUUID(), appointment_ref: randomUUID() };
  const bad = [
    { ...good, department: "Cardiology" },
    { ...good, claims: { full_name: "x" } },
    { ...good, subject_ref: randomUUID() },
    { ...good, hospital_id: randomUUID() },
    { ...good, workflow_id: "not-a-uuid" },
    { ...good, appointment_ref: 7 },
    { workflow_id: good.workflow_id },
  ];
  for (const payload of bad) {
    const reply = await link(h, payload, h.bearer);
    expect(reply.statusCode).toBe(422);
    expect(reply.json()).toEqual(invalidRequest);
  }
  expect(h.memory.links.size).toBe(0);
});

test("the pass code is 4 characters, the same on a repeat and in the status answer", async () => {
  const h = await harness();
  const first = await linkedReceipt(h);
  const second = await linkedReceipt(h);
  const { jwt, idempotencyKey } = await h.authorization(first.receipt);
  const answer = (await h.execute(jwt)).json<{ pass_code: string }>();
  expect(answer.pass_code).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}$/);
  expect((await h.execute(jwt)).json()).toEqual(answer);
  const other = await h.authorization(second.receipt);
  expect(
    (await h.execute(other.jwt)).json<{ pass_code: string }>().pass_code,
  ).not.toBe(answer.pass_code);
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${idempotencyKey}`,
    headers: h.bearer,
  });
  expect(status.json()).toEqual(answer);
});

test("H3-LIMITS the public presentation route is limited by address, gateway routes are not", async () => {
  const h = await harness();
  const send = () =>
    h.app.inject({
      method: "POST",
      url: "/verifications/presentations",
      payload: { challenge_ref: randomUUID(), presentation: "x" },
    });
  for (let i = 0; i < 20; i++) expect((await send()).statusCode).toBe(409);
  const refused = await send();
  expect(refused.statusCode).toBe(429);
  expect(refused.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
  expect(refused.headers["retry-after"]).toBeDefined();
  for (let i = 0; i < 30; i++)
    expect((await h.execute("a.b.c")).statusCode).toBe(403);
});

// Checking a pass

const passLifeMs = 14 * 86_400_000;

async function issuedPass(h: Harness) {
  const receipt = await h.seedReceipt();
  await h.memory.repository.linkAppointment(receipt.workflowId, randomUUID());
  const { jwt, idempotencyKey } = await h.authorization(receipt);
  const response = await h.execute(jwt);
  const { pass_code: passCode } = response.json<{ pass_code: string }>();
  return { receipt, idempotencyKey, passCode };
}
const checkPass = (h: Harness, payload: object, token = h.checkToken) =>
  h.app.inject({
    method: "POST",
    url: "/passes/check",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload,
  });

test("H4-PASS a live pass is valid in either case; the answer and the log name nothing", async () => {
  const h = await harness();
  const { receipt, passCode } = await issuedPass(h);
  h.logs.length = 0;
  for (const code of [passCode, passCode.toLowerCase()]) {
    const response = await checkPass(h, { pass_code: code });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ valid: true });
    expect(response.headers["cache-control"]).toBe("no-store");
  }
  const log = h.logs.join("");
  for (const secret of [
    passCode,
    receipt.workflowId,
    receipt.serviceSubjectRef,
    h.checkToken,
  ]) {
    expect(log).not.toContain(secret);
    expect(log).not.toContain(secret.toLowerCase());
  }
});

test("H4-PASS an unknown code and an ended pass get the same answer", async () => {
  let current = new Date(nowSeconds * 1000);
  const h = await harness({ now: () => current });
  const { passCode } = await issuedPass(h);
  const unknown = await checkPass(h, {
    pass_code: passCode === "2222" ? "3333" : "2222",
  });
  current = new Date(current.getTime() + passLifeMs - 1000);
  expect((await checkPass(h, { pass_code: passCode })).json()).toEqual({
    valid: true,
  });
  current = new Date(current.getTime() + 1000);
  const ended = await checkPass(h, { pass_code: passCode });
  expect(unknown.json()).toEqual({ valid: false });
  expect([ended.statusCode, ended.body]).toEqual([200, unknown.body]);
});

test("AUTH a pass check needs the check token, and that token opens nothing else", async () => {
  const h = await harness();
  const { passCode } = await issuedPass(h);
  for (const token of ["", h.token, h.serviceToken, `sgc_${"A".repeat(43)}`]) {
    const response = await checkPass(h, { pass_code: passCode }, token);
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain("valid");
  }
  const headers = { authorization: `Bearer ${h.checkToken}` };
  for (const [method, url] of [
    ["POST", "/verifications/challenges"],
    ["POST", "/operations/execute"],
    ["POST", "/appointments/links"],
    ["GET", `/operations/status?idempotency_key=${randomUUID()}`],
  ] as const)
    expect((await h.app.inject({ method, url, headers })).statusCode).toBe(401);
  for (const payload of [{}, { pass_code: passCode, workflow_id: "x" }])
    expect((await checkPass(h, payload)).statusCode).toBe(422);
});

test("H4-PASS the status of an issued pass carries its code again", async () => {
  const h = await harness();
  const { idempotencyKey, passCode } = await issuedPass(h);
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${idempotencyKey}`,
    headers: h.bearer,
  });
  expect(status.json()).toMatchObject({
    status: "SUCCEEDED",
    pass_code: passCode,
  });
});
