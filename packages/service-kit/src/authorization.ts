import { importJWK, jwtVerify, type JWK } from "jose";

export interface OperationAuthorization {
  idempotencyKey: string;
  workflowId: string;
  operation: string;
  receiptRef: string;
  serviceSubjectRef: string;
  intentRef: string | null;
  intentVersion: number | null;
  expiresAt: Date;
}

// The exact ADR-021 claim set. A missing or extra claim refuses the token.
const claimNames = [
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
];
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isUuid = (value: unknown): value is string =>
  typeof value === "string" && uuidPattern.test(value);
// The gateway's clock may run slightly ahead. Expiry gets no such allowance.
const iatLeewaySeconds = 5;

export async function verifyAuthorization(
  token: unknown,
  gatewayPublicJwk: JWK,
  serviceId: string,
  operation: string,
  now: Date,
): Promise<OperationAuthorization | undefined> {
  try {
    if (typeof token !== "string" || token.length === 0 || token.length > 4096)
      return undefined;
    const { payload } = await jwtVerify(
      token,
      await importJWK(gatewayPublicJwk, "ES256"),
      {
        algorithms: ["ES256"],
        issuer: "svagrant-gateway",
        audience: serviceId,
        currentDate: now,
        requiredClaims: ["exp", "iat", "jti"],
      },
    );
    if (Object.keys(payload).sort().join(",") !== claimNames.join(","))
      return undefined;
    if (payload.aud !== serviceId) return undefined;
    const issuedAt = payload.iat!;
    const expiresAt = payload.exp!;
    if (
      expiresAt <= issuedAt ||
      expiresAt - issuedAt > 60 ||
      issuedAt > Math.floor(now.getTime() / 1000) + iatLeewaySeconds
    )
      return undefined;
    if (
      !isUuid(payload.jti) ||
      !isUuid(payload.idempotency_key) ||
      !isUuid(payload.workflow_id) ||
      !isUuid(payload.receipt_ref) ||
      !isUuid(payload.service_subject_ref) ||
      payload.operation !== operation ||
      !(payload.intent_ref === null || isUuid(payload.intent_ref)) ||
      !(
        payload.intent_version === null ||
        (Number.isInteger(payload.intent_version) &&
          (payload.intent_version as number) >= 1)
      )
    )
      return undefined;
    return {
      idempotencyKey: payload.idempotency_key,
      workflowId: payload.workflow_id,
      operation: payload.operation,
      receiptRef: payload.receipt_ref,
      serviceSubjectRef: payload.service_subject_ref,
      intentRef: payload.intent_ref,
      intentVersion: payload.intent_version as number | null,
      expiresAt: new Date(expiresAt * 1000),
    };
  } catch {
    return undefined;
  }
}
