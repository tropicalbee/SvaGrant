import { randomUUID } from "node:crypto";

import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { afterEach, expect, test, vi } from "vitest";

import {
  address,
  birthDate,
  fullName,
  issuerId,
  makeHarness,
  mintCredential,
  nowSeconds,
  present,
  sha256,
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

// Challenges

test("challenge route refuses a missing or wrong gateway token", async () => {
  const h = await harness();
  const payload = {
    challenge_ref: randomUUID(),
    consent_request_id: randomUUID(),
    verification_request_id: randomUUID(),
    workflow_id: randomUUID(),
    operation: "book_appointment",
    policy_version: "1.0.0",
    required_claims: ["full_name", "date_of_birth"],
  };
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
      payload,
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: { code: "UNAUTHENTICATED", message: "Authentication required." },
    });
  }
});

test("a valid challenge request returns only a nonce, an audience and an expiry", async () => {
  const h = await harness();
  const response = await h.app.inject({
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
      required_claims: ["full_name", "date_of_birth"],
    },
  });
  expect(response.statusCode).toBe(200);
  const body = response.json<Record<string, string>>();
  expect(Object.keys(body).sort()).toEqual(["audience", "expires_at", "nonce"]);
  expect(body.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(body.audience).toBe("demo-hospital");
  expect(new Date(body.expires_at!).getTime()).toBeGreaterThan(
    nowSeconds * 1000,
  );
});

test("Claude contract change 1: re-sending an unconsumed challenge_ref issues a new nonce and retires the old one", async () => {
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

test("Claude contract change 1: the newest nonce for a re-sent challenge_ref verifies", async () => {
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

test("Claude contract change 1: a consumed challenge_ref cannot be issued again", async () => {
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
    payload: {
      challenge_ref: ref,
      consent_request_id: randomUUID(),
      verification_request_id: randomUUID(),
      workflow_id: randomUUID(),
      operation: "book_appointment",
      policy_version: "1.0.0",
      required_claims: ["full_name", "date_of_birth"],
    },
  });
  expect(again.statusCode).toBe(409);
  expect(again.body).not.toContain(challenge.nonce);
});

test("Claude contract change 1: an sgs_ token is refused on every gateway route", async () => {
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
    { required_claims: ["full_name", "date_of_birth", "gender"] },
    { required_claims: ["full_name"] },
    { required_claims: ["full_name", "full_name"] },
    { required_claims: ["full_name", "residential_address"] },
    { operation: "cancel_appointment" },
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
      payload: {
        challenge_ref: randomUUID(),
        consent_request_id: randomUUID(),
        verification_request_id: randomUUID(),
        workflow_id: randomUUID(),
        operation: "book_appointment",
        policy_version: "1.0.0",
        required_claims: ["full_name", "date_of_birth"],
        ...overrides,
      },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({
      error: { code: "VALIDATION_ERROR", message: "Invalid request." },
    });
    expect(response.body).not.toContain("TEST_PRIVATE_ECHO");
  }
});

test("a missing challenge body field is 422", async () => {
  const h = await harness();
  const response = await h.app.inject({
    method: "POST",
    url: "/verifications/challenges",
    headers: h.bearer,
    payload: { operation: "book_appointment" },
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
    payload: {
      challenge_ref: randomUUID(),
      consent_request_id: randomUUID(),
      verification_request_id: randomUUID(),
      workflow_id: randomUUID(),
      operation: "book_appointment",
      policy_version: "1.0.0",
      required_claims: ["full_name", "date_of_birth"],
      ...extra,
    },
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
  const save = vi.spyOn(h.memory.repository, "saveBinding");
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
  expect(save).not.toHaveBeenCalled();
});

test("ISSUE-046 CONS-03: a cross-device request object ends with the capped challenge", async () => {
  const h = await harness();
  const response = await ask(h, { cross_device: true, expires_at: at(60) });
  expect(response.statusCode).toBe(200);
  const { request_uri } = response.json<{ request_uri: string }>();
  const served = await h.app.inject({
    method: "GET",
    url: new URL(request_uri).pathname,
  });
  expect(served.statusCode).toBe(200);
  expect(decodeJwt(served.body).exp).toBe(nowSeconds + 60);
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
      issuer: "demo-hospital",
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
  expect(payload.operation).toBe("book_appointment");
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
  expect(stored.result).toBe("VERIFIED");
  expect(stored.serviceSubjectRef).toBe(payload.service_subject_ref);
  const patient = h.memory.patients.get(stored.serviceSubjectRef)!;
  expect(patient.claims).toEqual({
    full_name: fullName,
    date_of_birth: birthDate,
  });
});

test("no claim value appears in the receipt, the wallet response or the logs", async () => {
  const { h, challenge, presentation } = await verified();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  const token = sentReceipt(h);
  const decoded = Buffer.from(token.split(".")[1]!, "base64url").toString();
  const everything = [
    token,
    decoded,
    h.sent[0]!.init.body as string,
    response.body,
    h.logs.join(""),
  ].join("\n");
  for (const marker of [fullName, birthDate, address, "TEST_PRIVATE_"])
    expect(everything).not.toContain(marker);
  expect(everything).not.toContain(challenge.nonce);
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

test("VC-07 (service side): a presentation for another audience is REJECTED with a REJECTED receipt and no patient record", async () => {
  const { h, challenge, response } = await rejectedFor({
    audience: "urn:svagrant:attendant",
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
  expect(h.memory.patients.size).toBe(0);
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
  expect(h.memory.patients.size).toBe(0);
});

test("VC-10 (service side): extra disclosed claims are REJECTED", async () => {
  const { h, response } = await rejectedFor({
    claims: ["full_name", "date_of_birth", "residential_address"],
  });
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(h.memory.patients.size).toBe(0);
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

test("service_subject_ref is stable for one holder across verifications and differs for another holder", async () => {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const refs: string[] = [];
  for (let index = 0; index < 2; index += 1) {
    const challenge = await h.challenge();
    await h.submit({
      challenge_ref: challenge.challenge_ref,
      presentation: await present(credential, { nonce: challenge.nonce }),
    });
    const payload = JSON.parse(
      Buffer.from(sentReceipt(h, index).split(".")[1]!, "base64url").toString(),
    ) as { service_subject_ref: string };
    refs.push(payload.service_subject_ref);
  }
  expect(refs[0]).toBe(refs[1]);
  const second = await mintCredential();
  const h2 = await harness({ issuer: second });
  const challenge = await h2.challenge();
  await h2.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: await present(second, { nonce: challenge.nonce }),
  });
  const other = JSON.parse(
    Buffer.from(sentReceipt(h2).split(".")[1]!, "base64url").toString(),
  ) as { service_subject_ref: string };
  expect(other.service_subject_ref).not.toBe(refs[0]);
});

// Execution

test("AUTH-05 (service side): a valid authorization books once", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const { jwt, idempotencyKey } = await h.authorization(receipt);
  const response = await h.execute(jwt);
  expect(response.statusCode).toBe(200);
  const body = response.json<{ status: string; service_result_ref: string }>();
  expect(body.status).toBe("SUCCEEDED");
  expect(body.service_result_ref).toMatch(uuid);
  expect(h.memory.repository.bookings()).toBe(1);
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${idempotencyKey}`,
    headers: h.bearer,
  });
  expect(status.json()).toEqual({
    status: "SUCCEEDED",
    service_result_ref: body.service_result_ref,
  });
  expect(status.json()).not.toHaveProperty("receipt_ref");
  expect(status.json()).not.toHaveProperty("service_subject_ref");
});

test.each(["receiptRef", "serviceSubjectRef"] as const)(
  "HOSP-IDEM-02 AUTH-05 route refuses a replay with a different %s",
  async (field) => {
    const h = await harness();
    const receipt = await h.seedReceipt();
    const first = await h.authorization(receipt);
    expect((await h.execute(first.jwt)).statusCode).toBe(200);
    const before = structuredClone([...h.memory.operations]);
    if (field === "receiptRef") {
      const replacement = { ...receipt, receiptRef: randomUUID() };
      await h.memory.repository.recordReceipt(replacement);
      const replay = await h.authorization(replacement, {
        claims: { idempotency_key: first.idempotencyKey },
      });
      const refused = await h.execute(replay.jwt);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<{ error: { code: string } }>().error.code).toBe(
        "CONFLICT",
      );
    } else {
      // Seed an inconsistent persisted subject without replacing verification.
      // The route must compare both stored binding fields independently.
      const stored = h.memory.operations.get(first.idempotencyKey)!;
      Object.assign(stored, { serviceSubjectRef: randomUUID() });
      const mismatched = structuredClone([...h.memory.operations]);
      const refused = await h.execute(first.jwt);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<{ error: { code: string } }>().error.code).toBe(
        "CONFLICT",
      );
      expect([...h.memory.operations]).toEqual(mismatched);
      expect(h.memory.repository.bookings()).toBe(1);
      return;
    }
    expect([...h.memory.operations]).toEqual(before);
    expect(h.memory.repository.bookings()).toBe(1);
  },
);

test.each(["receiptRef", "serviceSubjectRef"] as const)(
  "HOSP-IDEM-03 AUTH-12 booking backstop refuses a replay with a different %s",
  async (field) => {
    const h = await harness();
    const receipt = await h.seedReceipt();
    const intent = (await h.memory.repository.latestIntent(
      receipt.workflowId,
    ))!;
    const input = {
      idempotencyKey: randomUUID(),
      receiptRef: receipt.receiptRef,
      serviceSubjectRef: receipt.serviceSubjectRef,
      workflowId: receipt.workflowId,
      slot: intent.slot,
      intentRef: intent.intentRef,
      intentVersion: intent.version,
      expiresAt: new Date((nowSeconds + 60) * 1000),
      now: () => new Date(nowSeconds * 1000),
    };
    const first = await h.memory.repository.book(input);
    expect(await h.memory.repository.book(input)).toEqual(first);
    const before = structuredClone([...h.memory.operations]);
    await expect(
      h.memory.repository.book({ ...input, [field]: randomUUID() }),
    ).rejects.toThrow("Hospital replay conflicts with stored booking");
    expect([...h.memory.operations]).toEqual(before);
    expect(h.memory.repository.bookings()).toBe(1);
  },
);

test("HOSP-IDEM-01 AUTH-05 (service side): the same idempotency key twice gives one booking and the same result", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const { jwt } = await h.authorization(receipt);
  const first = await h.execute(jwt);
  const second = await h.execute(jwt);
  expect(second.json()).toEqual(first.json());
  expect(h.memory.repository.bookings()).toBe(1);
});

test("AUTH-12 (service side): two concurrent calls with one key give one booking", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const { jwt } = await h.authorization(receipt);
  const [a, b] = await Promise.all([h.execute(jwt), h.execute(jwt)]);
  expect(a.statusCode).toBe(200);
  expect(b.json()).toEqual(a.json());
  expect(h.memory.repository.bookings()).toBe(1);
});

test("a second authorization with a new key books the next free slot, then SLOT_UNAVAILABLE", async () => {
  const h = await harness({ slots: ["2026-12-10T09:00:00Z"] });
  const receipt = await h.seedReceipt();
  const first = await h.execute((await h.authorization(receipt)).jwt);
  expect(first.json<{ status: string }>().status).toBe("SUCCEEDED");
  const second = await h.authorization(receipt);
  const failed = await h.execute(second.jwt);
  expect(failed.statusCode).toBe(200);
  expect(failed.json()).toEqual({ status: "FAILED", code: "SLOT_UNAVAILABLE" });
  expect(h.memory.repository.bookings()).toBe(1);
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${second.idempotencyKey}`,
    headers: h.bearer,
  });
  expect(status.json()).toEqual({ status: "FAILED", code: "SLOT_UNAVAILABLE" });
});

test("execute refuses a missing or wrong bearer token and books nothing", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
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
  expect(h.memory.repository.bookings()).toBe(0);
});

async function refused(
  build: (
    h: Harness,
    receipt: Awaited<ReturnType<Harness["seedReceipt"]>>,
  ) => Promise<string>,
) {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const response = await h.execute(await build(h, receipt));
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({
    error: {
      code: "INVALID_AUTHORIZATION",
      message: "Operation authorization refused.",
    },
  });
  expect(h.memory.repository.bookings()).toBe(0);
}

test("AUTH-06 (service side): an authorization for another audience is refused", () =>
  refused(
    async (h, r) =>
      (await h.authorization(r, { audience: "demo-attendant" })).jwt,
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
  const { exportedKeyPair } = await import("./support.js");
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
          claims: { operation: "cancel_appointment" },
        })
      ).jwt,
  ));

test("a receipt_ref this hospital never issued is refused", () =>
  refused(
    async (h, r) =>
      (await h.authorization(r, { claims: { receipt_ref: randomUUID() } })).jwt,
  ));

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

test("a REJECTED receipt cannot authorize a booking", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt("REJECTED");
  const response = await h.execute((await h.authorization(receipt)).jwt);
  expect(response.statusCode).toBe(403);
  expect(h.memory.repository.bookings()).toBe(0);
});

test("a garbage authorization or body shape is refused with no booking", async () => {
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
  expect(h.memory.repository.bookings()).toBe(0);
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
