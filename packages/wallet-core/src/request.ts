export type RequestErrorCode =
  | "REQUEST_MALFORMED"
  | "REQUEST_BAD_SIGNATURE"
  | "REQUEST_UNKNOWN_VERIFIER"
  | "REQUEST_CLAIMS_NOT_ALLOWED"
  | "REQUEST_EXPIRED"
  | "REQUEST_URI_REPLAYED"
  | "REQUEST_URI_EXPIRED";
export class RequestError extends Error {
  constructor(readonly code: RequestErrorCode) {
    super(code);
  }
}
export interface TrustedRequestVerifier {
  jwk: JsonWebKey & { kid?: string };
  fingerprint: string;
  responseOrigin: string;
}
export type RequestTrust = Readonly<Record<string, TrustedRequestVerifier>>;
export interface VerifiedRequest {
  clientId: string;
  nonce: string;
  state: string;
  responseUri: string;
  claims: string[];
  expiresAt: Date;
}
export interface VerificationOptions {
  clientId: string;
  trusted: RequestTrust;
  approvedClaims: readonly string[];
  now?: Date;
}

const audience = "https://self-issued.me/v2";
const opaque = /^[A-Za-z0-9_-]{43}$/;
const payloadKeys = [
  "iss",
  "client_id",
  "aud",
  "response_type",
  "response_mode",
  "response_uri",
  "nonce",
  "state",
  "dcql_query",
  "iat",
  "exp",
];
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
function bytes(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value))
    throw new RequestError("REQUEST_MALFORMED");
  const decoded = atob(
    value.replaceAll("-", "+").replaceAll("_", "/") +
      "=".repeat((4 - (value.length % 4)) % 4),
  );
  const result = Uint8Array.from(decoded, (char) => char.charCodeAt(0));
  const canonical = btoa(
    Array.from(result, (byte) => String.fromCharCode(byte)).join(""),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  if (canonical !== value) throw new RequestError("REQUEST_MALFORMED");
  return result;
}
function decode(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes(value)),
  );
  if (!object(parsed)) throw new RequestError("REQUEST_MALFORMED");
  return parsed;
}
function endpoint(value: string, noQuery = true): URL {
  const url = new URL(value);
  const local =
    url.hostname.endsWith(".localhost") || url.hostname.endsWith(".test");
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
    url.username ||
    url.password ||
    url.hash ||
    (noQuery && (url.search || value.includes("?"))) ||
    value.includes("#") ||
    /\s/.test(value)
  )
    throw new RequestError("REQUEST_MALFORMED");
  return url;
}

function verifierOrigin(value: string): string {
  const pinned = endpoint(value);
  if (pinned.pathname !== "/") throw new RequestError("REQUEST_MALFORMED");
  return pinned.origin;
}

export function presentationEndpoint(
  value: string,
  responseOrigin: string,
): string {
  const response = endpoint(value);
  if (
    response.origin !== verifierOrigin(responseOrigin) ||
    response.pathname !== "/verifications/presentations"
  )
    throw new RequestError("REQUEST_MALFORMED");
  return response.toString();
}

export async function spkiFingerprint(jwk: JsonWebKey): Promise<string> {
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
    throw new RequestError("REQUEST_UNKNOWN_VERIFIER");
  }
}

export function parseRequestUri(uri: string): {
  clientId: string;
  requestUri: string;
} {
  try {
    const parsed = new URL(uri);
    if (
      parsed.protocol !== "openid4vp:" ||
      parsed.host ||
      parsed.pathname ||
      parsed.hash ||
      parsed.username ||
      parsed.password ||
      parsed.searchParams.getAll("client_id").length !== 1 ||
      parsed.searchParams.getAll("request_uri").length !== 1 ||
      [...parsed.searchParams.keys()].some(
        (key) => !["client_id", "request_uri"].includes(key),
      )
    )
      throw new RequestError("REQUEST_MALFORMED");
    const clientId = parsed.searchParams.get("client_id")!;
    const requestUri = parsed.searchParams.get("request_uri")!;
    if (!clientId.trim() || clientId.length > 255 || uri.length > 4096)
      throw new RequestError("REQUEST_MALFORMED");
    endpoint(requestUri);
    return { clientId, requestUri };
  } catch {
    throw new RequestError("REQUEST_MALFORMED");
  }
}

export async function verifyRequestObject(
  token: string,
  options: VerificationOptions,
): Promise<VerifiedRequest> {
  try {
    if (!Object.hasOwn(options.trusted, options.clientId))
      throw new RequestError("REQUEST_UNKNOWN_VERIFIER");
    const trusted = options.trusted[options.clientId]!;
    if ((await spkiFingerprint(trusted.jwk)) !== trusted.fingerprint)
      throw new RequestError("REQUEST_UNKNOWN_VERIFIER");
    if (typeof token !== "string" || token.length > 8192)
      throw new RequestError("REQUEST_MALFORMED");
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((part) => !part))
      throw new RequestError("REQUEST_MALFORMED");
    const header = decode(parts[0]!);
    if (
      !exact(header, ["alg", "typ", "kid"]) ||
      header.alg !== "ES256" ||
      header.typ !== "oauth-authz-req+jwt" ||
      typeof header.kid !== "string" ||
      !header.kid
    )
      throw new RequestError("REQUEST_MALFORMED");
    if (trusted.jwk.kid !== undefined && header.kid !== trusted.jwk.kid)
      throw new RequestError("REQUEST_BAD_SIGNATURE");
    const jwk = trusted.jwk;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const signature = bytes(parts[2]!);
    if (
      signature.byteLength !== 64 ||
      !(await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        signature,
        new TextEncoder().encode(parts[0] + "." + parts[1]),
      ))
    )
      throw new RequestError("REQUEST_BAD_SIGNATURE");
    const payload = decode(parts[1]!);
    if (
      !exact(payload, payloadKeys) ||
      payload.iss !== options.clientId ||
      payload.client_id !== options.clientId ||
      payload.aud !== audience ||
      payload.response_type !== "vp_token" ||
      payload.response_mode !== "direct_post" ||
      typeof payload.response_uri !== "string" ||
      typeof payload.nonce !== "string" ||
      !opaque.test(payload.nonce) ||
      typeof payload.state !== "string" ||
      !opaque.test(payload.state) ||
      !Number.isSafeInteger(payload.iat) ||
      !Number.isSafeInteger(payload.exp)
    )
      throw new RequestError("REQUEST_MALFORMED");
    const iat = payload.iat as number,
      exp = payload.exp as number;
    const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
    if (!Number.isSafeInteger(now) || iat < 0 || exp <= iat || exp - iat > 600)
      throw new RequestError("REQUEST_MALFORMED");
    if (iat > now + 30 || exp <= now - 30)
      throw new RequestError("REQUEST_EXPIRED");
    presentationEndpoint(payload.response_uri, trusted.responseOrigin);
    const query = payload.dcql_query;
    if (
      !object(query) ||
      !exact(query, ["credentials"]) ||
      !Array.isArray(query.credentials) ||
      query.credentials.length !== 1
    )
      throw new RequestError("REQUEST_MALFORMED");
    const credential: unknown = query.credentials[0];
    if (
      !object(credential) ||
      !exact(credential, ["id", "format", "meta", "claims"]) ||
      credential.id !== "identity" ||
      credential.format !== "dc+sd-jwt" ||
      !object(credential.meta) ||
      !exact(credential.meta, ["vct_values"]) ||
      !Array.isArray(credential.meta.vct_values) ||
      credential.meta.vct_values.length !== 1 ||
      credential.meta.vct_values[0] !== "demo.identity.v1" ||
      !Array.isArray(credential.claims) ||
      !credential.claims.length ||
      credential.claims.length > 16
    )
      throw new RequestError("REQUEST_MALFORMED");
    const claims: string[] = [];
    for (const entry of credential.claims as unknown[]) {
      if (
        !object(entry) ||
        !exact(entry, ["path"]) ||
        !Array.isArray(entry.path) ||
        entry.path.length !== 1 ||
        typeof entry.path[0] !== "string" ||
        !/^[a-z][a-z0-9_]{0,63}$/.test(entry.path[0])
      )
        throw new RequestError("REQUEST_MALFORMED");
      claims.push(entry.path[0]);
    }
    if (new Set(claims).size !== claims.length)
      throw new RequestError("REQUEST_MALFORMED");
    if (
      !Array.isArray(options.approvedClaims) ||
      claims.some((claim) => !options.approvedClaims.includes(claim))
    )
      throw new RequestError("REQUEST_CLAIMS_NOT_ALLOWED");
    return {
      clientId: options.clientId,
      nonce: payload.nonce,
      state: payload.state,
      responseUri: payload.response_uri,
      claims,
      expiresAt: new Date(exp * 1000),
    };
  } catch (error) {
    if (error instanceof RequestError) throw error;
  }
  throw new RequestError("REQUEST_MALFORMED");
}

export async function fetchRequest(
  uri: string,
  options: Omit<VerificationOptions, "clientId"> & { fetch?: typeof fetch },
): Promise<VerifiedRequest> {
  try {
    const parsed = parseRequestUri(uri);
    if (!Object.hasOwn(options.trusted, parsed.clientId))
      throw new RequestError("REQUEST_UNKNOWN_VERIFIER");
    if (
      endpoint(parsed.requestUri).origin !==
      verifierOrigin(options.trusted[parsed.clientId]!.responseOrigin)
    )
      throw new RequestError("REQUEST_MALFORMED");
    const response = await (options.fetch ?? fetch)(parsed.requestUri, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      headers: { accept: "application/oauth-authz-req+jwt" },
      signal: AbortSignal.timeout(10000),
    });
    if (response.redirected) {
      await response.body?.cancel();
      throw new RequestError("REQUEST_MALFORMED");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new RequestError("REQUEST_MALFORMED");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw new RequestError("REQUEST_MALFORMED");
      }
      chunks.push(part.value);
    }
    const raw = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      raw.set(chunk, offset);
      offset += chunk.length;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    if (response.status === 410) {
      const body: unknown = JSON.parse(text);
      if (
        object(body) &&
        object(body.error) &&
        (body.error.code === "REQUEST_URI_REPLAYED" ||
          body.error.code === "REQUEST_URI_EXPIRED")
      )
        throw new RequestError(body.error.code);
    }
    if (
      response.status !== 200 ||
      !(response.headers.get("content-type") ?? "").startsWith(
        "application/oauth-authz-req+jwt",
      )
    )
      throw new RequestError("REQUEST_MALFORMED");
    return await verifyRequestObject(text, {
      ...options,
      clientId: parsed.clientId,
    });
  } catch (error) {
    if (error instanceof RequestError) throw error;
  }
  throw new RequestError("REQUEST_MALFORMED");
}
