import { randomBytes, randomUUID } from "node:crypto";

import { exportJWK, generateKeyPair, type JWK } from "jose";
import { beforeAll, expect, test } from "vitest";

import {
  basePresentation,
  bind,
  issuerId,
  mintedFixture,
  now,
  requiredClaims,
  statusUri,
} from "../../verifier-core/test/fixtures.js";
import { sha256, verifyAndSign } from "../src/index.js";

const verifierId = "demo-service";
const nonce = "synthetic-nonce";
let receiptJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  receiptJwk = { ...(await exportJWK(pair.privateKey)), kid: "KIT-test" };
});

const statusList = (body: string, status = 200, type?: string) =>
  Promise.resolve(
    new Response(body, {
      status,
      headers: { "content-type": type ?? "application/statuslist+jwt" },
    }),
  );

async function setup(
  options: {
    audience?: string;
    answer?: (token: string) => Promise<Response>;
    consumed?: boolean;
    requestRef?: string;
  } = {},
) {
  const fixture = await mintedFixture();
  const presentation = await bind(
    await basePresentation(fixture),
    fixture.holder.privateKey,
    { aud: options.audience ?? verifierId, nonce },
  );
  const binding = {
    challengeRef: randomUUID(),
    nonceSha256: sha256(nonce),
    consentRequestId: randomUUID(),
    verificationRequestId: randomUUID(),
    workflowId: randomUUID(),
    operation: "book_appointment",
    policyVersion: "1.0.0",
    requiredClaims: [...requiredClaims],
  };
  const steps: string[] = [];
  const run = (submitted = presentation) =>
    verifyAndSign(submitted, binding, {
      config: {
        serviceId: verifierId,
        verifierId,
        receiptJwk,
        subjectKey: randomBytes(32),
        trustedIssuers: { [issuerId]: [fixture.key] },
        statusListUrls: { [issuerId]: statusUri },
      },
      challenges: {
        consumeHash: () => {
          steps.push("consume");
          return Promise.resolve(
            options.consumed
              ? { ok: false, code: "NONCE_REPLAY" }
              : {
                  ok: true,
                  requestRef: options.requestRef ?? binding.challengeRef,
                },
          );
        },
      },
      fetchImpl: () => {
        steps.push("status");
        const token = fixture.statusList.token;
        return options.answer?.(token) ?? statusList(token);
      },
      clock: () => now,
      markConsumed: () => {
        steps.push("mark");
        return Promise.resolve();
      },
    });
  return { binding, run, steps, fixture };
}

test("ISSUE-057 a valid presentation is VERIFIED, with claims and a receipt", async () => {
  const { binding, run, steps } = await setup();
  const outcome = await run();
  if (!outcome.ok) throw new Error(outcome.code);
  expect(outcome.receipt.result).toBe("VERIFIED");
  expect(outcome.receipt.workflowId).toBe(binding.workflowId);
  expect(Object.keys(outcome.claims ?? {}).sort()).toEqual(
    [...requiredClaims].sort(),
  );
  expect(outcome.token.split(".")).toHaveLength(3);
  expect(steps).toEqual(["status", "consume", "mark"]);
});

test("a rejected presentation carries no claims", async () => {
  const { run } = await setup({ audience: "another-service" });
  const outcome = await run();
  if (!outcome.ok) throw new Error(outcome.code);
  expect(outcome.receipt.result).toBe("REJECTED");
  expect(outcome).not.toHaveProperty("claims");
});

test("VC-08: a wrong nonce is refused before anything is fetched or consumed", async () => {
  const { run, steps, fixture } = await setup();
  const forged = await bind(
    await basePresentation(fixture),
    fixture.holder.privateKey,
    { aud: verifierId, nonce: "other" },
  );
  expect(await run(forged)).toEqual({
    ok: false,
    status: 409,
    code: "NONCE_REPLAY",
  });
  expect(steps).toEqual([]);
});

test("VC-08: a challenge that cannot be consumed is refused and not marked", async () => {
  const { run, steps } = await setup({ consumed: true });
  expect(await run()).toEqual({
    ok: false,
    status: 409,
    code: "NONCE_REPLAY",
  });
  expect(steps).toEqual(["status", "consume"]);
});

test("VC-08: a challenge consumed for another request is refused", async () => {
  const { run, steps } = await setup({ requestRef: randomUUID() });
  expect(await run()).toEqual({
    ok: false,
    status: 409,
    code: "NONCE_REPLAY",
  });
  expect(steps).toEqual(["status", "consume"]);
});

test.each<[string, (token: string) => Promise<Response>]>([
  ["a network error", () => Promise.reject(new TypeError("fetch failed"))],
  ["a 404", (token) => statusList(token, 404)],
  ["another content type", (token) => statusList(token, 200, "text/plain")],
  ["an oversized list", () => statusList("a".repeat(65537))],
  ["an empty list", () => statusList("")],
])("%s leaves the challenge unused", async (_name, answer) => {
  const { run, steps } = await setup({ answer });
  expect(await run()).toEqual({
    ok: false,
    status: 503,
    code: "STATUS_UNAVAILABLE",
  });
  expect(steps).toEqual(["status"]);
});
