import { ES256, hasher } from "@owf/crypto";
export {
  signRequestObject,
  spkiFingerprint,
  RequestObjectError,
  type RequestObjectCode,
  type RequestObjectOptions,
} from "./request-object.js";
import { SdJwtInstance } from "@sd-jwt/core";
import { checkStatus, type StatusListInput } from "./status.js";
import { decodeJwt, decodeProtectedHeader, type JWK } from "jose";

export type VerifyErrorCode =
  | "UNTRUSTED_ISSUER"
  | "INVALID_SIGNATURE"
  | "VERIFIER_MISMATCH"
  | "CREDENTIAL_EXPIRED"
  | "CLAIM_NOT_ALLOWED"
  | "CREDENTIAL_REVOKED"
  | "CREDENTIAL_SUSPENDED"
  | "STATUS_UNAVAILABLE"
  | "MALFORMED";
export type { StatusListInput } from "./status.js";
export type TrustRegistry = Readonly<Record<string, readonly JWK[]>>;
export interface ExpectedPresentation {
  audience: string;
  nonce: string;
  requiredClaims: string[];
  trustedIssuers: TrustRegistry;
  statusList: StatusListInput;
  now?: Date;
}
export type VerificationResult =
  | { ok: true; claims: Record<string, unknown>; holderJwk: JWK }
  | { ok: false; code: VerifyErrorCode };

const metadata = new Set([
  "iss",
  "id",
  "status",
  "vct",
  "iat",
  "exp",
  "cnf",
  "_sd_alg",
]);
const protectedClaims = [
  "iss",
  "id",
  "iat",
  "nbf",
  "exp",
  "cnf",
  "vct",
  "vct#integrity",
  "aka_vcts",
  "status",
];
const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// The single-use nonce proves freshness, so a signer's clock running ahead is
// harmless.
const clockSkewSeconds = 60;
const keyBindingMaxAgeSeconds = 300;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasDisclosureParts(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasDisclosureParts);
  return (
    isObject(value) &&
    (Object.hasOwn(value, "_sd") ||
      Object.hasOwn(value, "...") ||
      Object.values(value).some(hasDisclosureParts))
  );
}

function validStatus(status: unknown): boolean {
  return (
    isObject(status) &&
    isObject(status.status_list) &&
    typeof status.status_list.idx === "number" &&
    Number.isSafeInteger(status.status_list.idx) &&
    status.status_list.idx >= 0 &&
    typeof status.status_list.uri === "string"
  );
}

function validProfile(
  payload: Record<string, unknown>,
): payload is Record<string, unknown> & { iss: string } {
  const binding = payload.cnf;
  return (
    typeof payload.iss === "string" &&
    !!payload.iss.trim() &&
    payload.vct === "demo.identity.v1" &&
    typeof payload.id === "string" &&
    uuidV4.test(payload.id) &&
    typeof payload.iat === "number" &&
    Number.isFinite(payload.iat) &&
    typeof payload.exp === "number" &&
    Number.isFinite(payload.exp) &&
    payload._sd_alg === "sha-256" &&
    Array.isArray(payload._sd) &&
    payload._sd.length > 0 &&
    payload._sd.every(
      (digest) => typeof digest === "string" && digest.length > 0,
    ) &&
    validStatus(payload.status) &&
    isObject(binding) &&
    isObject(binding.jwk) &&
    binding.jwk.kty === "EC" &&
    binding.jwk.crv === "P-256" &&
    !protectedClaims.some((name) => hasDisclosureParts(payload[name]))
  );
}

function isPublicP256(key: unknown): key is JWK {
  return (
    key !== null &&
    typeof key === "object" &&
    !Array.isArray(key) &&
    "kty" in key &&
    key.kty === "EC" &&
    "crv" in key &&
    key.crv === "P-256" &&
    "x" in key &&
    typeof key.x === "string" &&
    "y" in key &&
    typeof key.y === "string" &&
    !("d" in key)
  );
}

function holderKey(cnf: unknown): JWK | undefined {
  if (
    !cnf ||
    typeof cnf !== "object" ||
    Object.keys(cnf).length !== 1 ||
    !("jwk" in cnf)
  )
    return undefined;
  const key = cnf.jwk;
  if (!isPublicP256(key) || Object.keys(key).sort().join(",") !== "crv,kty,x,y")
    return undefined;
  return { kty: key.kty, crv: key.crv, x: key.x, y: key.y };
}

export async function verifyPresentation(
  presentation: string,
  expected: ExpectedPresentation,
): Promise<VerificationResult> {
  try {
    if (
      typeof presentation !== "string" ||
      typeof expected.audience !== "string" ||
      !expected.audience.trim() ||
      typeof expected.nonce !== "string" ||
      !expected.nonce.trim() ||
      !Array.isArray(expected.requiredClaims) ||
      expected.requiredClaims.some(
        (claim) => typeof claim !== "string" || !claim.trim(),
      ) ||
      new Set(expected.requiredClaims).size !== expected.requiredClaims.length
    )
      return { ok: false, code: "MALFORMED" };
    const currentDate = Math.floor(
      (expected.now ?? new Date()).getTime() / 1000,
    );
    if (!Number.isFinite(currentDate)) return { ok: false, code: "MALFORMED" };
    const parts = presentation.split("~");
    if (
      parts.length < 2 ||
      parts.slice(1, -1).some((part) => !part || part.includes("."))
    )
      return { ok: false, code: "MALFORMED" };
    const jwt = parts[0]!;
    const payload = decodeJwt(jwt);
    const header = decodeProtectedHeader(jwt);
    if (
      (header.typ !== "dc+sd-jwt" && header.typ !== "vc+sd-jwt") ||
      header.alg !== "ES256" ||
      !validProfile(payload)
    )
      return { ok: false, code: "MALFORMED" };
    const issuer = payload.iss;
    if (!Object.hasOwn(expected.trustedIssuers, issuer))
      return { ok: false, code: "UNTRUSTED_ISSUER" };
    const configuredKeys = expected.trustedIssuers[issuer];
    if (
      !configuredKeys ||
      !Array.isArray(configuredKeys) ||
      typeof header.kid !== "string"
    )
      return { ok: false, code: "UNTRUSTED_ISSUER" };
    const matching = (configuredKeys as readonly JWK[]).filter(
      (key) => key?.kid === header.kid,
    );
    const key = matching[0];
    if (matching.length !== 1 || !isPublicP256(key))
      return { ok: false, code: "UNTRUSTED_ISSUER" };
    const kbToken = parts[parts.length - 1]!;
    const kbPayload = kbToken ? decodeJwt(kbToken) : undefined;
    const verifier = new SdJwtInstance({
      hasher,
      verifier: await ES256.getVerifier(key),
      kbVerifier: async (data, signature, verifiedPayload) => {
        const bound = holderKey(verifiedPayload.cnf);
        if (!bound) return false;
        return (await ES256.getVerifier(bound))(data, signature);
      },
    });
    const options = {
      currentDate,
      skewSeconds: clockSkewSeconds,
      expectedIssuer: issuer,
      allowedIssuerAlgorithms: ["ES256"],
      allowedKeyBindingAlgorithms: ["ES256"],
      keyBindingNonce: expected.nonce,
      expectedKeyBindingAudience: expected.audience,
      keyBindingMaxAgeSeconds,
    };
    let attempt = options;
    let result = await verifier.safeVerify(presentation, attempt);
    let audienceMismatch = false;
    if (
      !result.success &&
      result.errors.length === 1 &&
      result.errors[0]?.code === "KEY_BINDING_SIGNATURE_INVALID" &&
      result.errors[0].message ===
        "Key binding verification failed: Verify Error: Invalid Key Binding audience" &&
      typeof kbPayload?.aud === "string" &&
      kbPayload.aud !== expected.audience
    ) {
      // The pinned library checks audience before the holder signature and hash.
      // Reverify all proofs against the claimed audience for classification only.
      attempt = { ...options, expectedKeyBindingAudience: kbPayload.aud };
      result = await verifier.safeVerify(presentation, attempt);
      audienceMismatch = result.success;
    }
    if (!result.success) {
      // Classify without the skew, which also hides expiry and proof age.
      const strict = await verifier.safeVerify(presentation, {
        ...attempt,
        skewSeconds: 0,
      });
      const errors = strict.success ? [] : strict.errors;
      if (errors.some((error) => error.code === "JWT_EXPIRED"))
        return { ok: false, code: "CREDENTIAL_EXPIRED" };
      if (
        errors.some(
          (error) =>
            error.code === "INVALID_SD_JWT" || error.code === "INVALID_VCT",
        )
      )
        return { ok: false, code: "MALFORMED" };
      return { ok: false, code: "INVALID_SIGNATURE" };
    }
    // The library's skew loosens every time check, not only iat, so the others
    // are repeated here without it.
    const credential = result.data.payload as { exp: number; nbf?: number };
    const proof = result.data.kb?.payload as
      { iat: number; exp?: number; nbf?: number } | undefined;
    if (credential.nbf !== undefined && credential.nbf > currentDate)
      return { ok: false, code: "INVALID_SIGNATURE" };
    if (credential.exp <= currentDate)
      return { ok: false, code: "CREDENTIAL_EXPIRED" };
    if (
      !proof ||
      proof.iat + keyBindingMaxAgeSeconds < currentDate ||
      (proof.exp !== undefined && proof.exp <= currentDate) ||
      (proof.nbf !== undefined && proof.nbf > currentDate)
    )
      return { ok: false, code: "INVALID_SIGNATURE" };
    const holderJwk = holderKey(result.data.payload.cnf);
    if (!holderJwk) return { ok: false, code: "INVALID_SIGNATURE" };
    if (
      protectedClaims.some(
        (name) =>
          Object.hasOwn(result.data.payload, name) &&
          !Object.hasOwn(payload, name),
      )
    )
      return { ok: false, code: "MALFORMED" };
    const claims = Object.fromEntries(
      Object.entries(result.data.payload).filter(
        ([name]) => !metadata.has(name),
      ),
    );
    const required = new Set(expected.requiredClaims);
    const received = Object.keys(claims);
    if (
      received.length !== required.size ||
      received.some((name) => !required.has(name))
    )
      return { ok: false, code: "CLAIM_NOT_ALLOWED" };
    if (audienceMismatch) return { ok: false, code: "VERIFIER_MISMATCH" };
    const reference = (
      payload.status as { status_list: { idx: number; uri: string } }
    ).status_list;
    const statusCode = await checkStatus(
      expected.statusList,
      reference,
      configuredKeys as readonly JWK[],
      expected.now ?? new Date(),
    );
    if (statusCode) return { ok: false, code: statusCode };
    return { ok: true, claims, holderJwk };
  } catch {
    return { ok: false, code: "MALFORMED" };
  }
}
