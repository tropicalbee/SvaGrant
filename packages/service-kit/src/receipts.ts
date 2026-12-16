import { randomUUID } from "node:crypto";

import { SignJWT, importJWK, type JWK } from "jose";

export interface AttendantReceiptFields {
  serviceId: string;
  workflowId: string;
  consentRequestId: string;
  verificationRequestId: string;
  challengeRef: string;
  operation: string;
  serviceSubjectRef: string;
  policyVersion: string;
  result: "VERIFIED" | "REJECTED";
}

export interface ReceiptFields extends AttendantReceiptFields {
  verificationMethod?: VerificationMethod;
}

export type VerificationMethod = "sd_jwt_demo" | "assisted_manual";

// One fixed pair per method; the two never share a level (ADR-034).
export const assuranceLevels: Record<VerificationMethod, string> = {
  sd_jwt_demo: "credential_demo",
  assisted_manual: "assisted_unverified",
};

async function sign(
  privateJwk: JWK,
  fields: AttendantReceiptFields,
  now: Date,
  method: VerificationMethod,
  assurance?: string,
): Promise<{ receiptRef: string; token: string }> {
  const receiptRef = randomUUID();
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
    ...(assurance === undefined ? {} : { assurance_level: assurance }),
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

// Hospital receipts always carry the method's fixed assurance level.
export function signReceipt(privateJwk: JWK, fields: ReceiptFields, now: Date) {
  const method = fields.verificationMethod ?? "sd_jwt_demo";
  return sign(privateJwk, fields, now, method, assuranceLevels[method]);
}

// Preserve the attendant's existing fixed credential receipt profile.
export function signAttendantReceipt(
  privateJwk: JWK,
  fields: AttendantReceiptFields,
  now: Date,
) {
  return sign(privateJwk, fields, now, "sd_jwt_demo");
}
