import { randomUUID } from "node:crypto";

import { SignJWT, importJWK, type JWK } from "jose";

export interface ReceiptFields {
  serviceId: string;
  workflowId: string;
  consentRequestId: string;
  verificationRequestId: string;
  challengeRef: string;
  operation: string;
  serviceSubjectRef: string;
  policyVersion: string;
  result: "VERIFIED" | "REJECTED";
  verificationMethod?: VerificationMethod;
}

export type VerificationMethod = "sd_jwt_demo" | "assisted_manual";

// One fixed pair per method; the two never share a level (ADR-034).
export const assuranceLevels: Record<VerificationMethod, string> = {
  sd_jwt_demo: "credential_demo",
  assisted_manual: "assisted_unverified",
};

// ADR-021 receipt: the exact claim set, no claim value, at most 300 seconds.
export async function signReceipt(
  privateJwk: JWK,
  fields: ReceiptFields,
  now: Date,
): Promise<{ receiptRef: string; token: string }> {
  const receiptRef = randomUUID();
  const method = fields.verificationMethod ?? "sd_jwt_demo";
  const issuedAt = Math.floor(now.getTime() / 1000);
  const token = await new SignJWT({
    workflow_id: fields.workflowId,
    consent_request_id: fields.consentRequestId,
    verification_request_id: fields.verificationRequestId,
    challenge_ref: fields.challengeRef,
    operation: fields.operation,
    service_subject_ref: fields.serviceSubjectRef,
    policy_version: fields.policyVersion,
    verification_method: method,
    assurance_level: assuranceLevels[method],
    result: fields.result,
  })
    .setProtectedHeader({
      alg: "ES256",
      typ: "svagrant-receipt+jwt",
      kid: privateJwk.kid!,
    })
    .setIssuer(fields.serviceId)
    .setAudience("svagrant-gateway")
    .setJti(receiptRef)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 300)
    .sign(await importJWK(privateJwk, "ES256"));
  return { receiptRef, token };
}
