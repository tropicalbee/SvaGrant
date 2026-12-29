import { readFile } from "node:fs/promises";

import { importJWK, type JWK } from "jose";

import type { TrustRegistry } from "../../verifier-core/src/index.js";
import { parseStatusLists } from "./status-list.js";

export interface VerifierSettings {
  policyVersion: string;
  requiredClaims: string[];
  gatewayTokenSha256: string;
  serviceToken: string;
  gatewayReceiptUrl: string;
  receiptJwk: JWK;
  gatewayPublicJwk: JWK;
  subjectKey: Buffer;
  trustedIssuers: TrustRegistry;
  statusListUrls: Record<string, string>;
}

function gatewayUrl(value: string): string {
  const invalid = "Invalid gateway receipt URL";
  if (!URL.canParse(value)) throw new Error(invalid);
  const url = new URL(value);
  const local =
    url.hostname.endsWith(".localhost") || url.hostname.endsWith(".test");
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
    url.username ||
    url.password
  )
    throw new Error(invalid);
  return url.toString();
}

// Messages name the setting or the service, never a value or a path.
export async function loadVerifierConfig(
  env: NodeJS.ProcessEnv,
  service: "hospital" | "attendant",
  parsePolicy: (text: string) => {
    version: string;
    requiredClaims: string[];
  },
): Promise<VerifierSettings> {
  const Service = service === "hospital" ? "Hospital" : "Attendant";
  const prefix = `SVAGRANT_${service.toUpperCase()}_`;
  const setting = (name: string): string => {
    const value = env[name];
    if (typeof value !== "string" || !value.trim())
      throw new Error(`Missing ${service} setting ${name}`);
    return value.trim();
  };
  const readText = (name: string, failure: string): Promise<string> =>
    readFile(setting(name), "utf8").catch(() => {
      throw new Error(failure);
    });
  const readJson = async (name: string): Promise<unknown> => {
    const path = setting(name);
    try {
      return JSON.parse(await readFile(path, "utf8")) as unknown;
    } catch {
      throw new Error(`${Service} key or issuer file is unreadable`);
    }
  };
  const p256 = async (value: unknown, wantPrivate: boolean): Promise<JWK> => {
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
      throw new Error(`Invalid ${service} key`);
    }
  };

  const policy = parsePolicy(
    await readText(
      `${prefix}POLICY_FILE`,
      `${Service} policy file is unreadable`,
    ),
  );
  const serviceToken = setting(`${prefix}SERVICE_TOKEN`);
  const gatewayTokenSha256 = setting(`${prefix}GATEWAY_TOKEN_SHA256`);
  if (
    !/^sgs_[A-Za-z0-9_-]{43}$/.test(serviceToken) ||
    !/^[0-9a-f]{64}$/.test(gatewayTokenSha256)
  )
    throw new Error(`Invalid ${service} service token`);
  const receiptJwk = await p256(
    await readJson(`${prefix}RECEIPT_JWK_FILE`),
    true,
  );
  if (typeof receiptJwk.kid !== "string" || !receiptJwk.kid)
    throw new Error(`Invalid ${service} key`);
  const gatewayPublicJwk = await p256(
    await readJson("SVAGRANT_GATEWAY_PUBLIC_JWK_FILE"),
    false,
  );
  const subjectKey = Buffer.from(
    (
      await readText(
        `${prefix}SUBJECT_KEY_FILE`,
        `${Service} subject key is unreadable`,
      )
    ).trim(),
    "utf8",
  );
  if (subjectKey.length < 32)
    throw new Error(`${Service} subject key too short`);
  const issuers = await readJson(`${prefix}ISSUER_JWKS_FILE`);
  if (
    !issuers ||
    typeof issuers !== "object" ||
    Array.isArray(issuers) ||
    Object.keys(issuers).length === 0 ||
    Object.values(issuers).some((keys) => !Array.isArray(keys))
  )
    throw new Error("Invalid trusted issuer file");
  return {
    policyVersion: policy.version,
    requiredClaims: policy.requiredClaims,
    gatewayTokenSha256,
    serviceToken,
    gatewayReceiptUrl: gatewayUrl(setting(`${prefix}GATEWAY_RECEIPT_URL`)),
    receiptJwk,
    gatewayPublicJwk,
    subjectKey,
    trustedIssuers: issuers as TrustRegistry,
    statusListUrls: parseStatusLists(env[`${prefix}STATUS_LISTS`]),
  };
}
