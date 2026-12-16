import { readFile } from "node:fs/promises";

import { importJWK, type CryptoKey, type JWK } from "jose";

export interface GatewayConfig {
  signingKey: CryptoKey;
  kid: string;
  gatewayUrl: string;
  serviceToken: string;
  fetch?: typeof fetch;
}

export interface IssuerConfig {
  url: string;
  offerSecret: string;
  fetch?: typeof fetch;
}

export function loadSourceKey(env: NodeJS.ProcessEnv): string {
  const key = env.SVAGRANT_WALLET_SOURCE_KEY;
  if (typeof key !== "string" || key.length < 32)
    throw new Error("Invalid wallet-auth source configuration");
  return key;
}

export function loadIssuerConfig(env: NodeJS.ProcessEnv): IssuerConfig {
  const invalidIssuer = "Invalid wallet-auth issuer configuration";
  try {
    const secret = env.SVAGRANT_ISSUER_OFFER_SECRET;
    if (typeof secret !== "string" || secret.length < 32)
      throw new Error(invalidIssuer);
    const url = new URL(env.SVAGRANT_ISSUER_URL ?? "");
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    )
      throw new Error(invalidIssuer);
    return { url: url.toString(), offerSecret: secret };
  } catch {
    throw new Error(invalidIssuer);
  }
}

const invalid = "Invalid wallet-auth gateway configuration";

function setting(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(invalid);
  return value.trim();
}

// Fails closed: a missing, public-only or non-P-256 key stops startup.
export async function loadGatewayConfig(
  env: NodeJS.ProcessEnv,
): Promise<GatewayConfig> {
  try {
    const jwk = JSON.parse(
      await readFile(
        setting(env, "SVAGRANT_WALLET_AUTH_SIGNING_JWK_FILE"),
        "utf8",
      ),
    ) as JWK;
    if (
      jwk === null ||
      typeof jwk !== "object" ||
      jwk.kty !== "EC" ||
      jwk.crv !== "P-256" ||
      typeof jwk.d !== "string" ||
      typeof jwk.x !== "string" ||
      typeof jwk.y !== "string"
    )
      throw new Error(invalid);
    const signingKey = await importJWK(jwk, "ES256");
    if (!("type" in signingKey) || signingKey.type !== "private")
      throw new Error(invalid);
    const serviceToken = setting(env, "SVAGRANT_WALLET_SERVICE_TOKEN");
    if (!/^sgw_[A-Za-z0-9_-]{43}$/.test(serviceToken)) throw new Error(invalid);
    const url = new URL(setting(env, "SVAGRANT_WALLET_GATEWAY_URL"));
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    )
      throw new Error(invalid);
    return {
      signingKey,
      kid: typeof jwk.kid === "string" && jwk.kid ? jwk.kid : "wallet-auth",
      gatewayUrl: url.toString(),
      serviceToken,
    };
  } catch {
    throw new Error(invalid);
  }
}
