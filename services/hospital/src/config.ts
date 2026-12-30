import { createHash } from "node:crypto";

import type { JWK } from "jose";

import { loadVerifierConfig } from "../../../packages/service-kit/src/settings.js";
import type { TrustRegistry } from "../../../packages/verifier-core/src/index.js";

export interface HospitalConfig {
  serviceId: string;
  verifierId: string;
  policyVersion: string;
  requiredClaims: string[];
  gatewayTokenSha256: string;
  serviceToken: string;
  gatewayReceiptUrl: string;
  receiptJwk: JWK;
  gatewayPublicJwk: JWK;
  subjectKey: Buffer;
  trustedIssuers: TrustRegistry;
  statusListUrls: Readonly<Record<string, string>>;
  // SHA-256 of the officer secret; absent leaves the officer route unregistered.
  officerTokenSha256?: string;
  // Where the desk checks an attendant pass; absent: it cannot.
  passCheck?: { url: string; token: string };
  // Empty: slots are made at request time (see visits.ts).
  slots: string[];
  publicBaseUrl?: string;
  // Origin of the web app, where a person who opens the form link is sent.
  pageUrl?: string;
  requestTtlSeconds?: number;
}

export const serviceId = "demo-hospital";
export const defaultVerifierId = "demo-hospital";
export function validatePublicBaseUrl(
  value: string,
  allowLocalhost = false,
): string {
  try {
    const url = new URL(value);
    const local =
      url.hostname.endsWith(".localhost") ||
      url.hostname.endsWith(".test") ||
      (allowLocalhost && url.hostname === "localhost");
    if (
      !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      value.includes("?") ||
      value.includes("#") ||
      !["", "/"].includes(url.pathname) ||
      /\s/.test(value)
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new Error("Invalid hospital public base URL");
  }
}

export function parsePolicy(text: string): {
  version: string;
  requiredClaims: string[];
} {
  const lines = text.split(/\r?\n/);
  const version = lines
    .map((line) => /^version:\s*"?(\d+\.\d+\.\d+)"?\s*$/.exec(line))
    .find((match) => match !== null)?.[1];
  const start = lines.findIndex((line) =>
    /^ {2}required_claims:\s*$/.test(line),
  );
  const requiredClaims: string[] = [];
  if (start >= 0) {
    for (const line of lines.slice(start + 1)) {
      const item = /^ {4}- ([a-z_]+)\s*$/.exec(line);
      if (!item) break;
      requiredClaims.push(item[1]!);
    }
  }
  if (
    !version ||
    requiredClaims.length === 0 ||
    new Set(requiredClaims).size !== requiredClaims.length
  )
    throw new Error("Invalid hospital policy");
  return { version, requiredClaims };
}

function pageOrigin(value: string): string {
  try {
    return validatePublicBaseUrl(value, true);
  } catch {
    throw new Error("Invalid page URL");
  }
}

// Without the token the hospital starts as before; with it, the attendant's
// address must be one that keeps the token private.
function passCheckSettings(env: NodeJS.ProcessEnv) {
  const token = env.SVAGRANT_ATTENDANT_CHECK_TOKEN?.trim();
  if (!token) return undefined;
  if (!/^sgc_[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error("Invalid attendant check token");
  try {
    return {
      url: validatePublicBaseUrl(env.SVAGRANT_ATTENDANT_URL?.trim() ?? ""),
      token,
    };
  } catch {
    throw new Error("Invalid attendant URL");
  }
}

export async function loadConfig(
  env: NodeJS.ProcessEnv,
): Promise<HospitalConfig> {
  const publicBaseUrl = validatePublicBaseUrl(
    env.SVAGRANT_HOSPITAL_PUBLIC_BASE_URL?.trim() ||
      "http://hospital.svagrant.localhost",
  );
  const pageUrl = pageOrigin(
    env.SVAGRANT_PAGE_URL?.trim() || "http://localhost:5173",
  );
  const rawTtl = env.SVAGRANT_HOSPITAL_REQUEST_TTL_SECONDS?.trim() || "300";
  const requestTtlSeconds = Number(rawTtl);
  if (
    !/^[0-9]{1,3}$/.test(rawTtl) ||
    requestTtlSeconds < 1 ||
    requestTtlSeconds > 600
  )
    throw new Error("Invalid hospital request TTL");
  const shared = await loadVerifierConfig(env, "hospital", parsePolicy);
  const officerToken = env.SVAGRANT_HOSPITAL_OFFICER_TOKEN?.trim();
  if (
    officerToken !== undefined &&
    !/^sgo_[A-Za-z0-9_-]{43}$/.test(officerToken)
  )
    throw new Error("Invalid hospital officer token");
  const passCheck = passCheckSettings(env);
  const slots = (env.SVAGRANT_HOSPITAL_SLOTS ?? "")
    .split(",")
    .map((slot) => slot.trim())
    .filter(Boolean);
  return {
    ...shared,
    publicBaseUrl,
    pageUrl,
    requestTtlSeconds,
    serviceId,
    verifierId: env.SVAGRANT_HOSPITAL_VERIFIER_ID?.trim() || defaultVerifierId,
    ...(officerToken
      ? {
          officerTokenSha256: createHash("sha256")
            .update(officerToken)
            .digest("hex"),
        }
      : {}),
    ...(passCheck ? { passCheck } : {}),
    slots,
  };
}
