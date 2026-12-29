import type { JWK } from "jose";

import { loadVerifierConfig } from "../../../packages/service-kit/src/settings.js";
import type { TrustRegistry } from "../../../packages/verifier-core/src/index.js";

export interface AttendantConfig {
  serviceId: string;
  verifierId: string;
  policyVersion: string;
  requiredClaims: string[];
  gatewayTokenSha256: string;
  // The hospital desk's token for checking a pass; absent leaves the route unregistered.
  checkTokenSha256?: string;
  serviceToken: string;
  gatewayReceiptUrl: string;
  receiptJwk: JWK;
  gatewayPublicJwk: JWK;
  subjectKey: Buffer;
  trustedIssuers: TrustRegistry;
  statusListUrls: Readonly<Record<string, string>>;
}

export const serviceId = "demo-attendant";
export const defaultVerifierId = "demo-attendant";
export const operation = "issue_attendant_pass";

function topLevel(lines: string[], name: string): string | undefined {
  const pattern = new RegExp(`^${name}:\\s*"?([A-Za-z0-9_.-]+)"?\\s*$`);
  return lines
    .map((line) => pattern.exec(line))
    .find((match) => match !== null)?.[1];
}

// Reads the reviewed policy file. Anything that does not describe this service's
// pass operation with a mandatory linked appointment is refused (fail closed).
export function parsePolicy(text: string): {
  version: string;
  requiredClaims: string[];
} {
  const lines = text.split(/\r?\n/);
  const version = topLevel(lines, "version");
  const start = lines.findIndex((line) =>
    /^ {2}required_claims:\s*$/.test(line),
  );
  const requiredClaims: string[] = [];
  if (start >= 0) {
    for (const line of lines.slice(start + 1)) {
      const item = /^ {4}- ([a-z_0-9]+)\s*$/.exec(line);
      if (!item) break;
      requiredClaims.push(item[1]!);
    }
  }
  if (
    !version ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    topLevel(lines, "service_id") !== serviceId ||
    topLevel(lines, "operation") !== operation ||
    !lines.some((line) =>
      /^ {2}requires_linked_appointment: true\s*$/.test(line),
    ) ||
    requiredClaims.length === 0 ||
    new Set(requiredClaims).size !== requiredClaims.length
  )
    throw new Error("Invalid attendant policy");
  return { version, requiredClaims };
}

export async function loadConfig(
  env: NodeJS.ProcessEnv,
): Promise<AttendantConfig> {
  const shared = await loadVerifierConfig(env, "attendant", parsePolicy);
  const checkTokenSha256 = env.SVAGRANT_ATTENDANT_CHECK_TOKEN_SHA256?.trim();
  if (checkTokenSha256 && !/^[0-9a-f]{64}$/.test(checkTokenSha256))
    throw new Error("Invalid attendant check token");
  return {
    ...shared,
    ...(checkTokenSha256 ? { checkTokenSha256 } : {}),
    serviceId,
    verifierId: env.SVAGRANT_ATTENDANT_VERIFIER_ID?.trim() || defaultVerifierId,
  };
}
