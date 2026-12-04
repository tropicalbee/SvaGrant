import { ES256, hasher } from "@owf/crypto";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import { decodeJwt, decodeProtectedHeader, type JWK } from "jose";

export type VerifyErrorCode =
  | "UNTRUSTED_ISSUER"
  | "INVALID_SIGNATURE"
  | "VERIFIER_MISMATCH"
  | "CREDENTIAL_EXPIRED"
  | "CLAIM_NOT_ALLOWED"
  | "MALFORMED";
export type TrustRegistry = Readonly<Record<string, readonly JWK[]>>;
export interface ExpectedPresentation {
  audience: string;
  nonce: string;
  requiredClaims: string[];
  trustedIssuers: TrustRegistry;
  now?: Date;
}
export type VerificationResult =
  | { ok: true; claims: Record<string, unknown>; holderJwk: JWK }
  | { ok: false; code: VerifyErrorCode };

const metadata = new Set(["iss", "vct", "iat", "exp", "cnf", "_sd_alg"]);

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
    const issuer = payload.iss;
    if (typeof issuer !== "string" || !issuer)
      return { ok: false, code: "MALFORMED" };
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp))
      return { ok: false, code: "MALFORMED" };
    if (Object.hasOwn(payload, "status"))
      return { ok: false, code: "MALFORMED" };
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
    const verifier = new SdJwtVcInstance({
      hasher,
      verifier: await ES256.getVerifier(key),
      kbVerifier: async (data, signature, verifiedPayload) => {
        const bound = holderKey(verifiedPayload.cnf);
        if (!bound) return false;
        return (await ES256.getVerifier(bound))(data, signature);
      },
      loadTypeMetadataFormat: false,
      fetch: () =>
        Promise.reject(new Error("Credential discovery is not supported")),
    });
    const options = {
      currentDate,
      skewSeconds: 0,
      expectedIssuer: issuer,
      expectedVct: "demo.identity.v1",
      allowedIssuerAlgorithms: ["ES256"],
      allowedKeyBindingAlgorithms: ["ES256"],
      keyBindingNonce: expected.nonce,
      expectedKeyBindingAudience: expected.audience,
      keyBindingMaxAgeSeconds: 300,
    };
    let result = await verifier.safeVerify(presentation, options);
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
      result = await verifier.safeVerify(presentation, {
        ...options,
        expectedKeyBindingAudience: kbPayload.aud,
      });
      audienceMismatch = result.success;
    }
    if (!result.success) {
      if (result.errors.some((error) => error.code === "JWT_EXPIRED"))
        return { ok: false, code: "CREDENTIAL_EXPIRED" };
      if (
        result.errors.some(
          (error) =>
            error.code === "INVALID_SD_JWT" || error.code === "INVALID_VCT",
        )
      )
        return { ok: false, code: "MALFORMED" };
      return { ok: false, code: "INVALID_SIGNATURE" };
    }
    const holderJwk = holderKey(result.data.payload.cnf);
    if (!holderJwk) return { ok: false, code: "INVALID_SIGNATURE" };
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
    return { ok: true, claims, holderJwk };
  } catch {
    return { ok: false, code: "MALFORMED" };
  }
}
