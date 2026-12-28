import { inflateSync } from "node:zlib";

import {
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  type JWK,
  type JWTPayload,
} from "jose";

export interface StatusListInput {
  uri: string;
  token: string;
}
export type StatusCode =
  "CREDENTIAL_REVOKED" | "CREDENTIAL_SUSPENDED" | "STATUS_UNAVAILABLE";

const maxListBytes = 65536;
const bitsPerEntry = 2;
// The list may be signed just after the caller read its clock (ISSUE-051).
const iatLeewaySeconds = 5;
const unavailable: StatusCode = "STATUS_UNAVAILABLE";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function entry(list: Buffer, index: number): number | undefined {
  const bit = index * bitsPerEntry;
  const byte = list[bit >> 3];
  if (byte === undefined) return undefined;
  return (byte >> (bit & 7)) & 3;
}

function decode(payload: JWTPayload): Buffer | undefined {
  const list = payload.status_list;
  if (
    !isRecord(list) ||
    list.bits !== bitsPerEntry ||
    typeof list.lst !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(list.lst)
  )
    return undefined;
  try {
    return inflateSync(Buffer.from(list.lst, "base64url"), {
      maxOutputLength: maxListBytes,
    });
  } catch {
    return undefined;
  }
}

/**
 * Checks one credential against a caller-supplied Token Status List. Performs
 * no IO and trusts only the issuer keys and the caller's own configured URI.
 * Returns undefined when the credential is valid.
 */
export async function checkStatus(
  input: unknown,
  credential: { idx: number; uri: string },
  issuerKeys: readonly JWK[],
  now: Date,
): Promise<StatusCode | undefined> {
  try {
    if (
      !isRecord(input) ||
      typeof input.uri !== "string" ||
      typeof input.token !== "string" ||
      !input.uri ||
      !input.token ||
      input.uri !== credential.uri
    )
      return unavailable;
    const header = decodeProtectedHeader(input.token);
    const matching = issuerKeys.filter((key) => key?.kid === header.kid);
    const key = matching[0];
    if (
      matching.length !== 1 ||
      !key ||
      key.kty !== "EC" ||
      key.crv !== "P-256" ||
      "d" in key ||
      header.alg !== "ES256"
    )
      return unavailable;
    const { payload } = await jwtVerify(
      input.token,
      await importJWK(key, "ES256"),
      {
        algorithms: ["ES256"],
        typ: "statuslist+jwt",
        currentDate: now,
        requiredClaims: ["sub", "iat", "exp"],
      },
    );
    const seconds = Math.floor(now.getTime() / 1000);
    if (
      payload.sub !== credential.uri ||
      typeof payload.iat !== "number" ||
      payload.iat > seconds + iatLeewaySeconds
    )
      return unavailable;
    const list = decode(payload);
    const value = list ? entry(list, credential.idx) : undefined;
    if (value === 0) return undefined;
    if (value === 1) return "CREDENTIAL_REVOKED";
    if (value === 2) return "CREDENTIAL_SUSPENDED";
    return unavailable;
  } catch {
    return unavailable;
  }
}
