import { importJWK, SignJWT, type JWK } from "jose";

export type RequestObjectCode =
  "REQUEST_MALFORMED" | "REQUEST_CLAIMS_NOT_ALLOWED";
export class RequestObjectError extends Error {
  constructor(readonly code: RequestObjectCode) {
    super(code);
  }
}
export interface RequestObjectOptions {
  clientId: string;
  responseUri: string;
  nonce: string;
  state: string;
  claims: readonly string[];
  policyClaims: readonly string[];
  expiresAt: Date;
  now?: Date;
}

const opaque = /^[A-Za-z0-9_-]{43}$/;
const claimName = /^[a-z][a-z0-9_]{0,63}$/;

export async function spkiFingerprint(jwk: JWK): Promise<string> {
  try {
    if (
      jwk.kty !== "EC" ||
      jwk.crv !== "P-256" ||
      typeof jwk.x !== "string" ||
      typeof jwk.y !== "string"
    )
      throw new Error();
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["verify"],
    );
    const digest = await crypto.subtle.digest(
      "SHA-256",
      await crypto.subtle.exportKey("spki", key),
    );
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    throw new RequestObjectError("REQUEST_MALFORMED");
  }
}

export async function signRequestObject(
  jwk: JWK,
  options: RequestObjectOptions,
): Promise<string> {
  try {
    const { clientId, responseUri, nonce, state, claims, policyClaims } =
      options;
    if (
      !Array.isArray(claims) ||
      !Array.isArray(policyClaims) ||
      claims.length === 0 ||
      claims.length > 16 ||
      policyClaims.length === 0 ||
      policyClaims.length > 16 ||
      claims.some((name: string) => !claimName.test(name)) ||
      policyClaims.some((name: string) => !claimName.test(name)) ||
      new Set(claims).size !== claims.length ||
      new Set(policyClaims).size !== policyClaims.length ||
      claims.length !== policyClaims.length ||
      claims.some((name) => !policyClaims.includes(name))
    )
      throw new RequestObjectError("REQUEST_CLAIMS_NOT_ALLOWED");
    const url = new URL(responseUri);
    const local =
      url.hostname.endsWith(".localhost") || url.hostname.endsWith(".test");
    const now = options.now ?? new Date();
    const iat = Math.floor(now.getTime() / 1000);
    const exp = Math.min(
      Math.floor(options.expiresAt.getTime() / 1000),
      iat + 600,
    );
    if (
      typeof clientId !== "string" ||
      !clientId.trim() ||
      clientId.length > 255 ||
      !opaque.test(nonce) ||
      !opaque.test(state) ||
      !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/verifications/presentations" ||
      !Number.isSafeInteger(iat) ||
      !Number.isSafeInteger(exp) ||
      exp <= iat ||
      jwk.kty !== "EC" ||
      jwk.crv !== "P-256" ||
      typeof jwk.d !== "string" ||
      typeof jwk.kid !== "string" ||
      !jwk.kid ||
      jwk.kid.length > 255
    )
      throw new RequestObjectError("REQUEST_MALFORMED");
    return await new SignJWT({
      iss: clientId,
      client_id: clientId,
      aud: "https://self-issued.me/v2",
      response_type: "vp_token",
      response_mode: "direct_post",
      response_uri: responseUri,
      nonce,
      state,
      dcql_query: {
        credentials: [
          {
            id: "identity",
            format: "dc+sd-jwt",
            meta: { vct_values: ["demo.identity.v1"] },
            claims: claims.map((name) => ({ path: [name] })),
          },
        ],
      },
      iat,
      exp,
    })
      .setProtectedHeader({
        alg: "ES256",
        typ: "oauth-authz-req+jwt",
        kid: jwk.kid,
      })
      .sign(await importJWK(jwk, "ES256"));
  } catch (error) {
    if (error instanceof RequestObjectError) throw error;
  }
  throw new RequestObjectError("REQUEST_MALFORMED");
}
