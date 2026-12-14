import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { importJWK, type JWK } from "jose";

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
  slots: string[];
  publicBaseUrl?: string;
  requestTtlSeconds?: number;
}

export const serviceId = "demo-hospital";
export const defaultVerifierId = "demo-hospital";
export function validatePublicBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    const local =
      url.hostname.endsWith(".localhost") || url.hostname.endsWith(".test");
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
export const defaultSlots = [
  "2026-12-10T09:00:00Z",
  "2026-12-10T09:30:00Z",
  "2026-12-10T10:00:00Z",
];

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

function setting(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (typeof value !== "string" || !value.trim())
    throw new Error(`Missing hospital setting ${name}`);
  return value.trim();
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    throw new Error("Hospital key or issuer file is unreadable");
  }
}

async function p256(value: unknown, wantPrivate: boolean): Promise<JWK> {
  try {
    const key = value as JWK;
    const hasPrivate = typeof key.d === "string";
    if (
      key.kty !== "EC" ||
      key.crv !== "P-256" ||
      typeof key.x !== "string" ||
      typeof key.y !== "string" ||
      hasPrivate !== wantPrivate
    )
      throw new Error("shape");
    await importJWK(key, "ES256");
    return key;
  } catch {
    throw new Error("Invalid hospital key");
  }
}

function gatewayUrl(value: string): string {
  const url = new URL(value);
  const local =
    url.hostname.endsWith(".localhost") || url.hostname.endsWith(".test");
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
    url.username ||
    url.password
  )
    throw new Error("Invalid gateway receipt URL");
  return url.toString();
}

function statusListUrls(value: string | undefined): Record<string, string> {
  if (value === undefined || !value.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Invalid status list setting");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid status list setting");
  const urls: Record<string, string> = {};
  for (const [issuer, url] of Object.entries(parsed)) {
    if (typeof url !== "string") throw new Error("Invalid status list setting");
    const parsedUrl = new URL(url);
    const local =
      parsedUrl.hostname.endsWith(".localhost") ||
      parsedUrl.hostname.endsWith(".test") ||
      parsedUrl.hostname === "localhost" ||
      parsedUrl.hostname === "127.0.0.1";
    if (
      !(
        parsedUrl.protocol === "https:" ||
        (parsedUrl.protocol === "http:" && local)
      ) ||
      parsedUrl.username ||
      parsedUrl.password ||
      parsedUrl.search ||
      parsedUrl.hash
    )
      throw new Error("Invalid status list setting");
    urls[issuer] = parsedUrl.toString();
  }
  return urls;
}

export async function loadConfig(
  env: NodeJS.ProcessEnv,
): Promise<HospitalConfig> {
  const publicBaseUrl = validatePublicBaseUrl(
    env.SVAGRANT_HOSPITAL_PUBLIC_BASE_URL?.trim() ||
      "http://hospital.svagrant.localhost",
  );
  const rawTtl = env.SVAGRANT_HOSPITAL_REQUEST_TTL_SECONDS?.trim() || "300";
  const requestTtlSeconds = Number(rawTtl);
  if (
    !/^[0-9]{1,3}$/.test(rawTtl) ||
    requestTtlSeconds < 1 ||
    requestTtlSeconds > 600
  )
    throw new Error("Invalid hospital request TTL");
  const policy = parsePolicy(
    await readFile(setting(env, "SVAGRANT_HOSPITAL_POLICY_FILE"), "utf8").catch(
      () => {
        throw new Error("Hospital policy file is unreadable");
      },
    ),
  );
  const serviceToken = setting(env, "SVAGRANT_HOSPITAL_SERVICE_TOKEN");
  const gatewayTokenSha256 = setting(
    env,
    "SVAGRANT_HOSPITAL_GATEWAY_TOKEN_SHA256",
  );
  if (
    !/^sgs_[A-Za-z0-9_-]{43}$/.test(serviceToken) ||
    !/^[0-9a-f]{64}$/.test(gatewayTokenSha256)
  )
    throw new Error("Invalid hospital service token");
  const receiptJwk = await p256(
    await readJson(setting(env, "SVAGRANT_HOSPITAL_RECEIPT_JWK_FILE")),
    true,
  );
  if (typeof receiptJwk.kid !== "string" || !receiptJwk.kid)
    throw new Error("Invalid hospital key");
  const gatewayPublicJwk = await p256(
    await readJson(setting(env, "SVAGRANT_GATEWAY_PUBLIC_JWK_FILE")),
    false,
  );
  const subjectKey = Buffer.from(
    (
      await readFile(
        setting(env, "SVAGRANT_HOSPITAL_SUBJECT_KEY_FILE"),
        "utf8",
      ).catch(() => {
        throw new Error("Hospital subject key is unreadable");
      })
    ).trim(),
    "utf8",
  );
  if (subjectKey.length < 32) throw new Error("Hospital subject key too short");
  const issuers = await readJson(
    setting(env, "SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE"),
  );
  if (
    !issuers ||
    typeof issuers !== "object" ||
    Array.isArray(issuers) ||
    Object.keys(issuers).length === 0 ||
    Object.values(issuers).some((keys) => !Array.isArray(keys))
  )
    throw new Error("Invalid trusted issuer file");
  const officerToken = env.SVAGRANT_HOSPITAL_OFFICER_TOKEN?.trim();
  if (
    officerToken !== undefined &&
    !/^sgo_[A-Za-z0-9_-]{43}$/.test(officerToken)
  )
    throw new Error("Invalid hospital officer token");
  const slots = (env.SVAGRANT_HOSPITAL_SLOTS ?? "")
    .split(",")
    .map((slot) => slot.trim())
    .filter(Boolean);
  return {
    publicBaseUrl,
    requestTtlSeconds,
    serviceId,
    verifierId: env.SVAGRANT_HOSPITAL_VERIFIER_ID?.trim() || defaultVerifierId,
    policyVersion: policy.version,
    requiredClaims: policy.requiredClaims,
    gatewayTokenSha256,
    serviceToken,
    gatewayReceiptUrl: gatewayUrl(
      setting(env, "SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL"),
    ),
    receiptJwk,
    gatewayPublicJwk,
    subjectKey,
    trustedIssuers: issuers as TrustRegistry,
    statusListUrls: statusListUrls(env.SVAGRANT_HOSPITAL_STATUS_LISTS),
    ...(officerToken
      ? {
          officerTokenSha256: createHash("sha256")
            .update(officerToken)
            .digest("hex"),
        }
      : {}),
    slots: slots.length > 0 ? slots : defaultSlots,
  };
}
