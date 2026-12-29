import { randomUUID } from "node:crypto";

import { importJWK, jwtVerify } from "jose";
import { afterEach, expect, test } from "vitest";

import {
  fullName,
  makeHarness,
  mintCredential,
  nowSeconds,
  present,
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

function assistedChallenge(h: Harness) {
  return h.challenge({ verification_method: "assisted_manual" });
}

async function sentPayload(h: Harness, index = 0) {
  const request = h.sent[index]!;
  const { receipt } = JSON.parse(request.init.body as string) as {
    receipt: string;
  };
  const { payload } = await jwtVerify(
    receipt,
    await importJWK(h.receiptKey.pub, "ES256"),
    {
      algorithms: ["ES256"],
      issuer: "demo-hospital",
      audience: "svagrant-gateway",
      currentDate: new Date(nowSeconds * 1000),
    },
  );
  return payload;
}

test("P3-ALT officer completion signs assisted_manual with assisted_unverified, never sd_jwt_demo", async () => {
  const h = await harness();
  const challenge = await assistedChallenge(h);
  const response = await h.officerComplete({
    challenge_ref: challenge.challenge_ref,
    outcome: "VERIFIED",
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    result: "VERIFIED",
    verification_method: "assisted_manual",
    assurance_level: "assisted_unverified",
  });
  const payload = await sentPayload(h);
  expect(payload.verification_method).toBe("assisted_manual");
  expect(payload.assurance_level).toBe("assisted_unverified");
  expect(payload.result).toBe("VERIFIED");
  expect(JSON.stringify(payload)).not.toContain("sd_jwt_demo");
  expect(JSON.stringify(payload)).not.toContain("credential_demo");
  const binding = (await h.memory.repository.findBinding(
    challenge.challenge_ref,
  ))!;
  expect(payload.workflow_id).toBe(binding.workflowId);
  expect(payload.verification_request_id).toBe(binding.verificationRequestId);
});

test("P3-ALT the credential path still signs sd_jwt_demo with credential_demo", async () => {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const challenge = await h.challenge();
  const presentation = await present(credential, { nonce: challenge.nonce });
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(response.json()).toEqual({ result: "VERIFIED" });
  const payload = await sentPayload(h);
  expect(payload.verification_method).toBe("sd_jwt_demo");
  expect(payload.assurance_level).toBe("credential_demo");
});

test("P3-ALT a REJECTED officer outcome is signed as assisted_manual and rejected", async () => {
  const h = await harness();
  const challenge = await assistedChallenge(h);
  const response = await h.officerComplete({
    challenge_ref: challenge.challenge_ref,
    outcome: "REJECTED",
  });
  expect(response.statusCode).toBe(200);
  const payload = await sentPayload(h);
  expect(payload.result).toBe("REJECTED");
  expect(payload.verification_method).toBe("assisted_manual");
  expect(payload.assurance_level).toBe("assisted_unverified");
  const stored = (await h.memory.repository.findReceipt(payload.jti!))!;
  expect(stored.result).toBe("REJECTED");
});

test("P3-ALT the officer route stores no identity claim", async () => {
  const h = await harness();
  const challenge = await assistedChallenge(h);
  await h.officerComplete({
    challenge_ref: challenge.challenge_ref,
    outcome: "VERIFIED",
  });
  expect(h.memory.patients.size).toBe(0);
  const extra = await h.officerComplete({
    challenge_ref: (await assistedChallenge(h)).challenge_ref,
    outcome: "VERIFIED",
    full_name: fullName,
  });
  expect(extra.statusCode).toBe(422);
  expect(h.memory.patients.size).toBe(0);
  expect(h.logs.join("")).not.toContain(h.officerToken);
  expect(JSON.stringify(h.sent)).not.toContain(h.officerToken);
});

test("P3-ALT the officer route refuses every token that is not the officer secret", async () => {
  const h = await harness();
  const challenge = await assistedChallenge(h);
  const payload = {
    challenge_ref: challenge.challenge_ref,
    outcome: "VERIFIED",
  };
  const impostors: (string | undefined)[] = [
    "",
    "Bearer",
    `Bearer sgo_${"A".repeat(43)}`,
    h.bearer.authorization,
    `Bearer ${h.serviceToken}`,
    `Bearer sgc_${"B".repeat(43)}`,
    `Bearer sga_${"C".repeat(43)}`,
    h.officerToken,
  ];
  for (const authorization of impostors) {
    const response = await h.officerComplete(payload, authorization);
    expect(response.statusCode).toBe(401);
    expect(response.json<{ error: { code: string } }>().error.code).toBe(
      "UNAUTHENTICATED",
    );
  }
  expect(h.sent).toHaveLength(0);
  const ok = await h.officerComplete(payload);
  expect(ok.statusCode).toBe(200);
});

test("P3-ALT the officer token does not authorize the gateway routes", async () => {
  const h = await harness();
  const response = await h.app.inject({
    method: "POST",
    url: "/verifications/challenges",
    headers: { authorization: `Bearer ${h.officerToken}` },
    payload: {},
  });
  expect(response.statusCode).toBe(401);
});

test("P3-ALT the officer route is absent when no officer secret is configured", async () => {
  const h = await harness({ officer: false });
  const response = await h.officerComplete({
    challenge_ref: randomUUID(),
    outcome: "VERIFIED",
  });
  expect(response.statusCode).toBe(404);
});

test("P3-ALT completing an unknown, credential-method or finished request fails", async () => {
  const h = await harness();
  const unknown = await h.officerComplete({
    challenge_ref: randomUUID(),
    outcome: "VERIFIED",
  });
  expect(unknown.statusCode).toBe(404);
  const credentialChallenge = await h.challenge();
  const wrongMethod = await h.officerComplete({
    challenge_ref: credentialChallenge.challenge_ref,
    outcome: "VERIFIED",
  });
  expect(wrongMethod.statusCode).toBe(404);
  expect(h.challenges.isConsumed(credentialChallenge.nonce)).toBe(false);
  const challenge = await assistedChallenge(h);
  const body = { challenge_ref: challenge.challenge_ref, outcome: "VERIFIED" };
  expect((await h.officerComplete(body)).statusCode).toBe(200);
  const again = await h.officerComplete(body);
  expect(again.statusCode).toBe(409);
  const flipped = await h.officerComplete({ ...body, outcome: "REJECTED" });
  expect(flipped.statusCode).toBe(409);
  expect(h.sent).toHaveLength(1);
});

test("P3-ALT an assisted challenge cannot be completed with a presentation", async () => {
  const credential = await mintCredential();
  const h = await harness({ issuer: credential });
  const challenge = await assistedChallenge(h);
  const presentation = await present(credential, { nonce: challenge.nonce });
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  expect(response.statusCode).toBe(409);
  expect(h.challenges.isConsumed(challenge.nonce)).toBe(false);
  expect(h.sent).toHaveLength(0);
});

test("P3-ALT a failed receipt delivery is reported, not hidden", async () => {
  const h = await harness();
  h.setGatewayStatus(500);
  const challenge = await assistedChallenge(h);
  const response = await h.officerComplete({
    challenge_ref: challenge.challenge_ref,
    outcome: "VERIFIED",
  });
  expect(response.statusCode).toBe(502);
  expect(response.json<{ error: { code: string } }>().error.code).toBe(
    "RECEIPT_DELIVERY_FAILED",
  );
});

test("ISSUE-057 the officer route survives one lost receipt", async () => {
  const h = await harness();
  const challenge = await assistedChallenge(h);
  h.queueGateway(() => Promise.reject(new TypeError("fetch failed")));
  const response = await h.officerComplete({
    challenge_ref: challenge.challenge_ref,
    outcome: "VERIFIED",
  });
  expect(response.statusCode).toBe(200);
  expect(h.sent).toHaveLength(2);
  expect(h.sent[1]!.init.body).toBe(h.sent[0]!.init.body);
});

test("P3-ALT an unknown verification method on the challenge route is refused", async () => {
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
      verification_method: "otp",
    },
  });
  expect(response.statusCode).toBe(422);
});
