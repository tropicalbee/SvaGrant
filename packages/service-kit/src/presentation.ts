import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import { decodeJwt, type JWK } from "jose";

import {
  verifyPresentation,
  type TrustRegistry,
} from "../../verifier-core/src/index.js";

import { signReceipt } from "./receipts.js";
import { deriveSubjectRef } from "./subject.js";

export interface ChallengeIssuer {
  issue(
    requestRef: string,
    notAfter?: Date,
    maxSeconds?: number,
  ): Promise<{ nonce: string; expiresAt: Date }>;
  consumeHash(
    verifierId: string,
    nonceSha256: string,
    now: Date,
  ): Promise<{ ok: true; requestRef: string } | { ok: false; code: string }>;
}

export interface VerifierConfig {
  serviceId: string;
  verifierId: string;
  receiptJwk: JWK;
  subjectKey: Buffer;
  trustedIssuers: TrustRegistry;
  statusListUrls: Readonly<Record<string, string>>;
}

export interface PresentationBinding {
  challengeRef: string;
  nonceSha256: string;
  consentRequestId: string;
  verificationRequestId: string;
  workflowId: string;
  operation: string;
  policyVersion: string;
  requiredClaims: string[];
}

export type PresentationOutcome =
  | { ok: false; status: 409; code: "NONCE_REPLAY" }
  | { ok: false; status: 503; code: "STATUS_UNAVAILABLE" }
  | {
      ok: true;
      receipt: {
        receiptRef: string;
        serviceSubjectRef: string;
        workflowId: string;
        operation: string;
        result: "VERIFIED" | "REJECTED";
      };
      token: string;
      // Present only when VERIFIED.
      claims?: Record<string, unknown>;
    };

export const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function presentationNonce(presentation: string): string | undefined {
  try {
    const nonce = decodeJwt(presentation.split("~").at(-1) ?? "").nonce;
    return typeof nonce === "string" ? nonce : undefined;
  } catch {
    return undefined;
  }
}

const maxStatusBytes = 65536;

function credentialIssuer(presentation: string): string | undefined {
  try {
    const issuer = decodeJwt(presentation.split("~")[0] ?? "").iss;
    return typeof issuer === "string" ? issuer : undefined;
  } catch {
    return undefined;
  }
}

// The URL comes from the service's own configuration, keyed by issuer. A
// failure of any kind yields an empty token, which verifier-core refuses.
async function fetchStatusList(
  fetchImpl: typeof fetch,
  url: string | undefined,
): Promise<string> {
  if (!url) return "";
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      headers: { accept: "application/statuslist+jwt" },
      signal: AbortSignal.timeout(5000),
    });
    if (
      response.status !== 200 ||
      response.redirected ||
      !(response.headers.get("content-type") ?? "").startsWith(
        "application/statuslist+jwt",
      )
    ) {
      await response.body?.cancel();
      return "";
    }
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxStatusBytes) {
        await reader.cancel();
        return "";
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8").trim();
  } catch {
    return "";
  }
}

function matchesNonce(nonce: string, expectedHash: string): boolean {
  return (
    /^[0-9a-f]{64}$/.test(expectedHash) &&
    timingSafeEqual(
      Buffer.from(sha256(nonce), "hex"),
      Buffer.from(expectedHash, "hex"),
    )
  );
}

const replay = { ok: false, status: 409, code: "NONCE_REPLAY" } as const;

// Consumes the challenge, verifies and signs. The caller records the receipt
// and only then delivers it.
export async function verifyAndSign(
  presentation: string,
  binding: PresentationBinding,
  {
    config,
    challenges,
    fetchImpl,
    clock,
    markConsumed,
  }: {
    config: VerifierConfig;
    challenges: Pick<ChallengeIssuer, "consumeHash">;
    fetchImpl: typeof fetch;
    clock: () => Date;
    markConsumed: (challengeRef: string) => Promise<void>;
  },
): Promise<PresentationOutcome> {
  // ADR-013: only a caller holding the nonce may consume (ISSUE-012), and
  // consumption precedes verification so it never runs on a reusable challenge.
  const nonce = presentationNonce(presentation);
  if (nonce === undefined || !matchesNonce(nonce, binding.nonceSha256))
    return replay;
  // Fetched before consumption, so an outage leaves the challenge usable.
  const issuer = credentialIssuer(presentation);
  const statusUrl =
    issuer !== undefined && Object.hasOwn(config.statusListUrls, issuer)
      ? config.statusListUrls[issuer]
      : undefined;
  const statusToken = await fetchStatusList(fetchImpl, statusUrl);
  if (statusUrl !== undefined && statusToken === "")
    return { ok: false, status: 503, code: "STATUS_UNAVAILABLE" };
  const now = clock();
  const consumed = await challenges.consumeHash(
    config.verifierId,
    binding.nonceSha256,
    now,
  );
  if (!consumed.ok || consumed.requestRef !== binding.challengeRef)
    return replay;
  await markConsumed(binding.challengeRef);
  const verification = await verifyPresentation(presentation, {
    statusList: { uri: statusUrl ?? "", token: statusToken },
    audience: config.verifierId,
    nonce,
    requiredClaims: binding.requiredClaims,
    trustedIssuers: config.trustedIssuers,
    now,
  });
  const result = verification.ok ? "VERIFIED" : "REJECTED";
  const serviceSubjectRef = verification.ok
    ? await deriveSubjectRef(verification.holderJwk, config.subjectKey)
    : randomUUID();
  const { receiptRef, token } = await signReceipt(
    config.receiptJwk,
    {
      serviceId: config.serviceId,
      workflowId: binding.workflowId,
      consentRequestId: binding.consentRequestId,
      verificationRequestId: binding.verificationRequestId,
      challengeRef: binding.challengeRef,
      operation: binding.operation,
      serviceSubjectRef,
      policyVersion: binding.policyVersion,
      result,
    },
    now,
  );
  return {
    ok: true,
    receipt: {
      receiptRef,
      serviceSubjectRef,
      workflowId: binding.workflowId,
      operation: binding.operation,
      result,
    },
    token,
    ...(verification.ok ? { claims: verification.claims } : {}),
  };
}
