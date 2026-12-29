import type { GatewayConfig } from "./config.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface PendingConsent {
  request_id: string;
  workflow_id: string;
  service_id: string;
  purpose: string;
  requested_claims: string[];
  policy_version: string;
  verifier_challenge_ref: string;
  status: string;
  expires_at: string;
  audience: string;
}
export interface PendingPage {
  items: PendingConsent[];
  next_cursor: string | null;
}
export interface DecisionResult {
  request_id: string;
  status: string;
  challenge_ref: string | null;
  nonce: string | null;
  audience: string | null;
  expires_at: string | null;
  // Present only for an approved cross-device decision.
  request_uri?: string;
  openid4vp_uri?: string;
  state?: string;
}

// Gateway error codes the wallet may pass to the citizen, with wallet-auth's own fixed text.
export const passThrough: Readonly<
  Record<string, { status: number; message: string }>
> = {
  VALIDATION_ERROR: { status: 422, message: "Invalid request" },
  FORBIDDEN: { status: 403, message: "Access denied" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Request conflict" },
  CONSENT_EXPIRED: { status: 403, message: "Consent expired" },
  CONSENT_REJECTED: { status: 403, message: "Consent rejected" },
  POLICY_DENIED: { status: 403, message: "Policy denied" },
  POLICY_CHANGED: { status: 409, message: "Policy changed" },
  CLAIM_NOT_ALLOWED: { status: 403, message: "Claim not allowed" },
  SUBJECT_MISMATCH: { status: 403, message: "Subject mismatch" },
  NONCE_REPLAY: { status: 409, message: "Challenge rejected" },
  GRANT_REQUIRED: { status: 403, message: "Grant required" },
};

export class UpstreamError extends Error {}
export class GatewayRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly fixedMessage: string,
  ) {
    super(code);
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 2048;
const id = (value: unknown): value is string =>
  typeof value === "string" && uuid.test(value);
const nullable = (value: unknown): string | null => {
  if (value === null) return null;
  if (text(value)) return value;
  throw new UpstreamError();
};

const nullableId = (value: unknown): string | null => {
  if (value === null) return null;
  if (id(value)) return value;
  throw new UpstreamError();
};

function pendingItem(value: unknown): PendingConsent {
  if (
    !record(value) ||
    !id(value.request_id) ||
    !id(value.workflow_id) ||
    !text(value.service_id) ||
    !text(value.purpose) ||
    !Array.isArray(value.requested_claims) ||
    !value.requested_claims.every(text) ||
    !text(value.policy_version) ||
    !id(value.verifier_challenge_ref) ||
    !text(value.status) ||
    !text(value.expires_at) ||
    !text(value.audience)
  )
    throw new UpstreamError();
  return {
    request_id: value.request_id,
    workflow_id: value.workflow_id,
    service_id: value.service_id,
    purpose: value.purpose,
    requested_claims: [...value.requested_claims],
    policy_version: value.policy_version,
    verifier_challenge_ref: value.verifier_challenge_ref,
    status: value.status,
    expires_at: value.expires_at,
    audience: value.audience,
  };
}

export function createGatewayClient(config: GatewayConfig) {
  async function call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    try {
      const response = await (config.fetch ?? fetch)(
        new URL(path, config.gatewayUrl),
        {
          method,
          redirect: "error",
          headers: {
            authorization: `Bearer ${config.serviceToken}`,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(10000),
        },
      );
      if (
        response.redirected ||
        (response.status >= 300 && response.status < 400)
      )
        throw new UpstreamError();
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        parsed = undefined;
      }
      return { status: response.status, body: parsed };
    } catch {
      throw new UpstreamError();
    }
  }

  // Decision and challenge reissue share the answer and refusal shapes.
  async function approval(
    requestId: string,
    action: "decision" | "challenge",
    body: unknown,
  ): Promise<DecisionResult> {
    const result = await call(
      "POST",
      `/api/v1/wallet/consents/${encodeURIComponent(requestId)}/${action}`,
      body,
    );
    const payload = result.body;
    if (result.status >= 400 && result.status < 500) {
      const error = record(payload) ? payload.error : undefined;
      const code =
        record(error) && typeof error.code === "string"
          ? error.code
          : undefined;
      const known =
        code !== undefined && Object.hasOwn(passThrough, code)
          ? passThrough[code]
          : undefined;
      if (code && known && known.status === result.status)
        throw new GatewayRefusal(code, known.status, known.message);
      throw new UpstreamError();
    }
    if (
      result.status !== 200 ||
      !record(payload) ||
      payload.request_id !== requestId ||
      !text(payload.status)
    )
      throw new UpstreamError();
    const request = {
      request_uri: nullable(payload.request_uri ?? null),
      openid4vp_uri: nullable(payload.openid4vp_uri ?? null),
      state: nullable(payload.state ?? null),
    };
    const given = Object.values(request).filter((item) => item !== null);
    // All three or none; a partial set is a gateway fault.
    if (given.length !== 0 && given.length !== 3) throw new UpstreamError();
    return {
      request_id: payload.request_id,
      status: payload.status,
      challenge_ref: nullableId(payload.challenge_ref ?? null),
      nonce: nullable(payload.nonce ?? null),
      audience: nullable(payload.audience ?? null),
      expires_at: nullable(payload.expires_at ?? null),
      ...(request.request_uri !== null &&
      request.openid4vp_uri !== null &&
      request.state !== null
        ? {
            request_uri: request.request_uri,
            openid4vp_uri: request.openid4vp_uri,
            state: request.state,
          }
        : {}),
    };
  }

  return {
    // Repeatable. A practice person gets a gateway user that ends with them.
    async register(accountRef: string, expiresAt: Date): Promise<void> {
      const result = await call("POST", "/api/v1/wallet/accounts", {
        account_ref: accountRef,
        guest_expires_at: expiresAt.toISOString(),
      });
      if (
        (result.status !== 200 && result.status !== 201) ||
        !record(result.body) ||
        result.body.status !== "READY"
      )
        throw new UpstreamError();
    },
    async pending(accountRef: string): Promise<PendingPage> {
      const result = await call(
        "GET",
        `/api/v1/wallet/consents/pending?account_ref=${encodeURIComponent(accountRef)}`,
      );
      const page = result.body;
      if (
        result.status !== 200 ||
        !record(page) ||
        !Array.isArray(page.items) ||
        !(page.next_cursor === null || text(page.next_cursor))
      )
        throw new UpstreamError();
      return {
        items: page.items.map(pendingItem),
        next_cursor: page.next_cursor,
      };
    },
    async decide(
      requestId: string,
      decision: {
        wallet_account_ref: string;
        wallet_event_ref: string;
        decision: "APPROVED" | "REJECTED";
        approved_claims: string[];
        cross_device?: true;
      },
    ): Promise<DecisionResult> {
      return approval(requestId, "decision", decision);
    },
    async reissue(
      requestId: string,
      request: { wallet_account_ref: string; cross_device?: true },
    ): Promise<DecisionResult> {
      return approval(requestId, "challenge", request);
    },
  };
}
