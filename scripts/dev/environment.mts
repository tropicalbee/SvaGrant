const settings = {
  issuer: [
    "SVAGRANT_ISSUER_KEY_DIRECTORY",
    "SVAGRANT_ISSUER_PROFILES_FILE",
    "SVAGRANT_ISSUER_URL",
  ],
  gateway: [
    "DATABASE_URL_GATEWAY",
    "SVAGRANT_REGISTRY_DIR",
    "SVAGRANT_AGENTS_DIR",
    "SVAGRANT_WALLET_AUTH_PUBLIC_JWK",
    "SVAGRANT_WALLET_SERVICE_TOKEN_SHA256",
    "SVAGRANT_HOSPITAL_SERVICE_TOKEN_SHA256",
    "SVAGRANT_ATTENDANT_SERVICE_TOKEN_SHA256",
    "SVAGRANT_GATEWAY_HOSPITAL_TOKEN",
    "SVAGRANT_GATEWAY_ATTENDANT_TOKEN",
    "SVAGRANT_GATEWAY_SIGNING_JWK_FILE",
  ],
  "wallet-auth": [
    "DATABASE_URL_WALLET_AUTH",
    "SVAGRANT_WALLET_AUTH_SIGNING_JWK_FILE",
    "SVAGRANT_WALLET_SERVICE_TOKEN",
    "SVAGRANT_WALLET_GATEWAY_URL",
    "SVAGRANT_WALLET_AUTH_URL",
  ],
  hospital: [
    "DATABASE_URL_HOSPITAL",
    "SVAGRANT_HOSPITAL_SERVICE_TOKEN",
    "SVAGRANT_HOSPITAL_GATEWAY_TOKEN_SHA256",
    "SVAGRANT_HOSPITAL_POLICY_FILE",
    "SVAGRANT_HOSPITAL_RECEIPT_JWK_FILE",
    "SVAGRANT_HOSPITAL_SUBJECT_KEY_FILE",
    "SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE",
    "SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL",
    "SVAGRANT_HOSPITAL_VERIFIER_ID",
    "SVAGRANT_HOSPITAL_SLOTS",
    "SVAGRANT_HOSPITAL_PORT",
    "SVAGRANT_GATEWAY_PUBLIC_JWK_FILE",
    "SVAGRANT_HOSPITAL_URL",
  ],
  "gateway-seed": ["DATABASE_URL_GATEWAY"],
} as const;

export function childEnvironment(
  service: keyof typeof settings,
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const allowed: ReadonlySet<string> = new Set(settings[service]);
  const runtime = new Set(["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"]);
  return Object.fromEntries(
    Object.entries(source).filter(
      ([name, value]) =>
        value !== undefined &&
        (allowed.has(name) || runtime.has(name.toUpperCase())),
    ),
  );
}
