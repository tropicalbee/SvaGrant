import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { decodeJwt, exportJWK, generateKeyPair } from "jose";
import { expect, test } from "vitest";

import { signReceipt as signAttendant } from "../../../services/attendant/src/receipts.js";
import { signReceipt as signHospital } from "../../../services/hospital/src/receipts.js";

// The gateway is the authority on the claim names and method and level pairs.
async function gatewayContract() {
  const source = await readFile(
    new URL(
      "../../../python/gateway/src/svagrant_gateway/receipts/__init__.py",
      import.meta.url,
    ),
    "utf8",
  );
  const model = /^class VerifiedReceipt\(BaseModel\):\r?\n((?: {4}.*\r?\n)+)/m;
  const table = /^METHOD_ASSURANCE = \{([^}]*)\}/m;
  const claims = [...model.exec(source)![1]!.matchAll(/^ {4}(\w+):/gm)]
    .map((match) => match[1]!)
    .filter((name) => name !== "model_config");
  const levels = new Map(
    [...table.exec(source)![1]!.matchAll(/"(\w+)": "(\w+)"/g)].map((match) => [
      match[1]!,
      match[2]!,
    ]),
  );
  return { claims: claims.sort(), levels };
}

test.each([
  ["attendant", signAttendant, undefined, "sd_jwt_demo"],
  ["hospital", signHospital, undefined, "sd_jwt_demo"],
  ["hospital", signHospital, "assisted_manual", "assisted_manual"],
] as const)(
  "ISSUE-050 the %s receipt carries exactly the gateway's claims (%#)",
  async (_service, sign, requested, method) => {
    const { claims, levels } = await gatewayContract();
    const { privateKey } = await generateKeyPair("ES256", {
      extractable: true,
    });
    const { token } = await sign(
      { ...(await exportJWK(privateKey)), kid: "contract" },
      {
        serviceId: "demo-service",
        workflowId: randomUUID(),
        consentRequestId: randomUUID(),
        verificationRequestId: randomUUID(),
        challengeRef: randomUUID(),
        operation: "operation",
        serviceSubjectRef: randomUUID(),
        policyVersion: "1.0.0",
        result: "VERIFIED",
        ...(requested ? { verificationMethod: requested } : {}),
      },
      new Date(),
    );
    const payload = decodeJwt(token);
    expect(Object.keys(payload).sort()).toEqual(claims);
    expect(payload.verification_method).toBe(method);
    expect(payload.assurance_level).toBe(levels.get(method));
    expect([...levels.keys()].sort()).toEqual([
      "assisted_manual",
      "sd_jwt_demo",
    ]);
  },
);
