import { readFile } from "node:fs/promises";
import { importJWK, type JWK } from "jose";
import pg from "pg";
import { createChallengeStore } from "../../packages/challenge-store/src/index.js";
import type { TrustRegistry } from "../../packages/verifier-core/src/index.js";
import { buildAttendantApp } from "../../services/attendant/src/app.js";
import {
  defaultVerifierId,
  parsePolicy,
  serviceId,
  type AttendantConfig,
} from "../../services/attendant/src/config.js";
import { createPgRepository } from "../../services/attendant/src/index.js";
import { parseStatusLists, statusListFetch } from "./status-list.mts";

// Development host for the attendant: reads its own settings only, the way the
// hospital's host does. The service source itself stays free of process wiring.
function setting(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing attendant setting ${name}`);
  return value;
}

async function readJson(name: string): Promise<unknown> {
  return JSON.parse(await readFile(setting(name), "utf8")) as unknown;
}

async function p256(value: unknown, wantPrivate: boolean): Promise<JWK> {
  const key = value as JWK;
  if (
    key.kty !== "EC" ||
    key.crv !== "P-256" ||
    typeof key.x !== "string" ||
    typeof key.y !== "string" ||
    (typeof key.d === "string") !== wantPrivate
  )
    throw new Error("Invalid attendant key");
  await importJWK(key, "ES256");
  return key;
}

async function loadConfig(): Promise<AttendantConfig> {
  const policy = parsePolicy(
    await readFile(setting("SVAGRANT_ATTENDANT_POLICY_FILE"), "utf8"),
  );
  const serviceToken = setting("SVAGRANT_ATTENDANT_SERVICE_TOKEN");
  const gatewayTokenSha256 = setting("SVAGRANT_ATTENDANT_GATEWAY_TOKEN_SHA256");
  if (
    !/^sgs_[A-Za-z0-9_-]{43}$/.test(serviceToken) ||
    !/^[0-9a-f]{64}$/.test(gatewayTokenSha256)
  )
    throw new Error("Invalid attendant service token");
  const receiptJwk = await p256(
    await readJson("SVAGRANT_ATTENDANT_RECEIPT_JWK_FILE"),
    true,
  );
  const gatewayPublicJwk = await p256(
    await readJson("SVAGRANT_GATEWAY_PUBLIC_JWK_FILE"),
    false,
  );
  const subjectKey = Buffer.from(
    (
      await readFile(setting("SVAGRANT_ATTENDANT_SUBJECT_KEY_FILE"), "utf8")
    ).trim(),
    "utf8",
  );
  if (subjectKey.length < 32)
    throw new Error("Attendant subject key too short");
  const issuers = await readJson("SVAGRANT_ATTENDANT_ISSUER_JWKS_FILE");
  if (!issuers || typeof issuers !== "object" || Array.isArray(issuers))
    throw new Error("Invalid trusted issuer file");
  return {
    serviceId,
    verifierId:
      process.env.SVAGRANT_ATTENDANT_VERIFIER_ID?.trim() || defaultVerifierId,
    policyVersion: policy.version,
    requiredClaims: policy.requiredClaims,
    gatewayTokenSha256,
    serviceToken,
    gatewayReceiptUrl: setting("SVAGRANT_ATTENDANT_GATEWAY_RECEIPT_URL"),
    receiptJwk,
    gatewayPublicJwk,
    subjectKey,
    trustedIssuers: issuers as TrustRegistry,
    statusListUrls: parseStatusLists(
      process.env.SVAGRANT_ATTENDANT_STATUS_LISTS,
    ),
  };
}

const config = await loadConfig();
const fetchImpl = statusListFetch(process.env.SVAGRANT_ISSUER_URL);
const pool = new pg.Pool({
  connectionString: setting("DATABASE_URL_ATTENDANT"),
});
const repository = createPgRepository(pool);
const challenges = createChallengeStore(pool, {
  verifierId: config.verifierId,
  ttlSeconds: 300,
});
const app = buildAttendantApp({
  config,
  repository,
  challenges,
  fetchImpl,
});
app.get("/healthz", () => ({ status: "ok" }));
app.addHook("onClose", () => pool.end());
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
try {
  await challenges.migrate();
  await repository.migrate();
  await app.listen({
    host: "localhost",
    port: Number(new URL(setting("SVAGRANT_ATTENDANT_URL")).port),
  });
} catch {
  await app.close();
  throw new Error("Attendant startup failed");
}
