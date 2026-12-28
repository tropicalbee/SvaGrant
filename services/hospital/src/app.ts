import {
  verifyAuthorization,
  signReceipt,
  deriveSubjectRef,
} from "../../../packages/service-kit/src/index.js";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Writable } from "node:stream";

import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { decodeJwt } from "jose";

import { verifyPresentation } from "../../../packages/verifier-core/src/index.js";

import type { HospitalConfig } from "./config.js";

import type { InputBinding, PrivateIntent, Repository } from "./repository.js";
import {
  ExpiredAuthorizationError,
  InvalidIntentError,
  ReplayConflictError,
} from "./repository.js";

import {
  createRequestIssuer,
  MemoryRequestStore,
  openid4vpUri,
  requestObjectPlugin,
  type RequestStore,
} from "./oid4vp.js";

export type { HospitalConfig } from "./config.js";

export interface ChallengeIssuer {
  issue(
    requestRef: string,
    notAfter?: Date,
  ): Promise<{ nonce: string; expiresAt: Date }>;
  consumeHash(
    verifierId: string,
    nonceSha256: string,
    now: Date,
  ): Promise<{ ok: true; requestRef: string } | { ok: false; code: string }>;
}
export interface HospitalAppOptions {
  config: HospitalConfig;
  repository: Repository;
  challenges: ChallengeIssuer;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  logStream?: Writable;
  requestStore?: RequestStore;
}

const operation = "book_appointment";
const uuid = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const uuidSchema = { type: "string", pattern: uuid };
const emptyQuery = {
  type: "object",
  additionalProperties: false,
  properties: {},
};
const errorResponse = {
  type: "object",
  additionalProperties: false,
  required: ["error"],
  properties: {
    error: {
      type: "object",
      additionalProperties: false,
      required: ["code", "message"],
      properties: { code: { type: "string" }, message: { type: "string" } },
    },
  },
};
const errors = { "4xx": errorResponse, "5xx": errorResponse };
const operationOutcomes = [
  {
    type: "object",
    additionalProperties: false,
    required: ["status", "service_result_ref"],
    properties: {
      status: { const: "SUCCEEDED" },
      service_result_ref: uuidSchema,
    },
  },
  {
    type: "object",
    additionalProperties: false,
    required: ["status", "code"],
    properties: {
      status: { const: "FAILED" },
      code: { const: "SLOT_UNAVAILABLE" },
    },
  },
];
// Nothing is stored for a missing or outdated private form, so only execute reports it.
const missingForm = { status: "FAILED", code: "PRIVATE_REFERENCE_INVALID" };
const messages: Record<string, string> = {
  UNAUTHENTICATED: "Authentication required.",
  VALIDATION_ERROR: "Invalid request.",
  NOT_FOUND: "Not found.",
  NONCE_REPLAY: "Challenge is not usable.",
  CONFLICT: "Request is already completed.",
  INVALID_AUTHORIZATION: "Operation authorization refused.",
  RECEIPT_DELIVERY_FAILED: "Receipt could not be delivered.",
  INTERNAL_ERROR: "Internal error.",
  INVALID_REQUEST: "Invalid request.",
  SLOT_UNAVAILABLE: "Selected slot is unavailable.",
  INTENT_SYNC_FAILED: "Private selection could not be synchronized.",
  STATE_MISMATCH: "Presentation state does not match.",
  GATEWAY_UNAVAILABLE: "Request service is unavailable.",
  STATUS_UNAVAILABLE: "Credential status is unavailable.",
};

function fail(reply: FastifyReply, status: number, code: string) {
  return reply.code(status).send({ error: { code, message: messages[code] } });
}

const sha256 = (value: string) =>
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

// The URL comes from the hospital's own configuration, keyed by issuer. A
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

export function buildHospitalApp(options: HospitalAppOptions) {
  const { config, repository, challenges } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const expectedTokenHash = Buffer.from(config.gatewayTokenSha256, "hex");
  const requiredClaims = new Set(config.requiredClaims);
  const app = Fastify({
    bodyLimit: 8192,
    ajv: {
      customOptions: {
        removeAdditional: false,
        coerceTypes: false,
        useDefaults: false,
      },
    },
    logger: {
      level: "info",
      ...(options.logStream ? { stream: options.logStream } : {}),
      serializers: {
        req(request: FastifyRequest) {
          return { method: request.method };
        },
      },
    },
  });
  const clock = () => {
    const value = (options.now ?? (() => new Date()))();
    if (!Number.isFinite(value.getTime()))
      throw new Error("Invalid hospital clock");
    return new Date(value);
  };
  const requestStore = options.requestStore ?? new MemoryRequestStore();
  const requestIssuer = createRequestIssuer(config, requestStore, clock);
  app.register(requestObjectPlugin, { store: requestStore, now: clock });

  app.setErrorHandler((error, _request, reply) => {
    const status =
      error instanceof Error && "statusCode" in error
        ? (error.statusCode as number | undefined)
        : undefined;
    const validation = error instanceof Error && "validation" in error;
    if (validation || status === 400)
      return fail(reply, 422, "VALIDATION_ERROR");
    if (typeof status === "number" && status >= 400 && status < 500)
      return fail(reply, status, "INVALID_REQUEST");
    return fail(reply, 500, "INTERNAL_ERROR");
  });
  app.setNotFoundHandler((_request, reply) => fail(reply, 404, "NOT_FOUND"));

  async function requireGateway(request: FastifyRequest, reply: FastifyReply) {
    const match = /^Bearer (sgg_[A-Za-z0-9_-]{43})$/.exec(
      request.headers.authorization ?? "",
    );
    const presented = Buffer.from(sha256(match?.[1] ?? ""), "hex");
    if (!match || !timingSafeEqual(presented, expectedTokenHash))
      return fail(reply, 401, "UNAUTHENTICATED");
    return undefined;
  }

  const inputBindings = new WeakMap<FastifyRequest, InputBinding>();
  async function requireInput(request: FastifyRequest, reply: FastifyReply) {
    const match = /^Bearer (sgi_[A-Za-z0-9_-]{43})$/.exec(
      request.headers.authorization ?? "",
    );
    const hash = sha256(match?.[1] ?? "");
    const binding = match ? await repository.findInput(hash) : undefined;
    if (
      !match ||
      !binding ||
      binding.operation !== operation ||
      binding.expiresAt <= clock() ||
      !/^[0-9a-f]{64}$/.test(binding.inputHash) ||
      !timingSafeEqual(
        Buffer.from(hash, "hex"),
        Buffer.from(binding.inputHash, "hex"),
      )
    )
      return fail(reply, 401, "UNAUTHENTICATED");
    inputBindings.set(request, binding);
    return undefined;
  }
  const intentResponse = {
    type: "object",
    additionalProperties: false,
    required: ["intent_ref", "intent_version", "department", "slot", "reason"],
    properties: {
      intent_ref: uuidSchema,
      intent_version: { type: "integer", minimum: 1 },
      department: { type: "string" },
      slot: { type: "string" },
      reason: { type: ["string", "null"] },
    },
  };
  function citizenIntent(row: PrivateIntent) {
    return {
      intent_ref: row.intentRef,
      intent_version: row.version,
      department: row.department,
      slot: row.slot,
      reason: row.reason,
    };
  }
  async function syncIntent(row: PrivateIntent): Promise<boolean> {
    if (row.syncedAt) return true;
    try {
      const response = await fetchImpl(
        new URL("/api/v1/services/intents", config.gatewayReceiptUrl),
        {
          method: "POST",
          redirect: "error",
          credentials: "omit",
          headers: {
            authorization: `Bearer ${config.serviceToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            workflow_id: row.workflowId,
            operation,
            intent_ref: row.intentRef,
            intent_version: row.version,
          }),
          signal: AbortSignal.timeout(10000),
        },
      );
      await response.body?.cancel();
      if (!response.ok || response.redirected) return false;
      await repository.markIntentSynced(row.intentRef, row.version, clock());
      return true;
    } catch {
      return false;
    }
  }

  app.post<{ Body: { workflow_id: string; operation: string } }>(
    "/intents/inputs",
    {
      onRequest: requireGateway,
      schema: {
        querystring: emptyQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["workflow_id", "operation"],
          properties: {
            workflow_id: uuidSchema,
            operation: { const: operation },
          },
        },
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["input_token", "expires_at"],
            properties: {
              input_token: {
                type: "string",
                pattern: "^sgi_[A-Za-z0-9_-]{43}$",
              },
              expires_at: { type: "string", format: "date-time" },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const token = "sgi_" + randomBytes(32).toString("base64url");
      const expiresAt = new Date(clock().getTime() + 15 * 60 * 1000);
      await repository.saveInput({
        inputHash: sha256(token),
        workflowId: request.body.workflow_id,
        operation: request.body.operation,
        expiresAt,
      });
      reply.header("Cache-Control", "no-store");
      return { input_token: token, expires_at: expiresAt.toISOString() };
    },
  );
  app.get(
    "/intents/slots",
    {
      onRequest: requireInput,
      schema: {
        querystring: emptyQuery,
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["slots"],
            properties: { slots: { type: "array", items: { type: "string" } } },
          },
        },
      },
    },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      return { slots: await repository.availableSlots(config.slots) };
    },
  );
  app.get(
    "/intents/current",
    {
      onRequest: requireInput,
      schema: {
        querystring: emptyQuery,
        response: { ...errors, 200: intentResponse },
      },
    },
    async (request, reply) => {
      const row = await repository.latestIntent(
        inputBindings.get(request)!.workflowId,
      );
      if (!row) return fail(reply, 404, "NOT_FOUND");
      reply.header("Cache-Control", "no-store");
      return citizenIntent(row);
    },
  );
  app.post<{ Body: { department: string; slot: string; reason?: string } }>(
    "/intents",
    {
      onRequest: requireInput,
      schema: {
        querystring: emptyQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["department", "slot"],
          properties: {
            department: { type: "string", minLength: 1, maxLength: 64 },
            slot: { type: "string", minLength: 1, maxLength: 128 },
            reason: { type: "string", maxLength: 256 },
          },
        },
        response: { ...errors, 200: intentResponse },
      },
    },
    async (request, reply) => {
      if (!config.slots.includes(request.body.slot))
        return fail(reply, 422, "VALIDATION_ERROR");
      const workflowId = inputBindings.get(request)!.workflowId;
      // Contending submissions retry pending syncs, without editing immutable rows.
      for (let attempt = 0; attempt < 3; attempt++) {
        const pending = await repository.latestIntent(workflowId, false);
        if (pending && !pending.syncedAt && !(await syncIntent(pending)))
          return fail(reply, 502, "INTENT_SYNC_FAILED");
        const written = await repository.saveIntent(workflowId, {
          ...request.body,
          reason: request.body.reason ?? null,
        });
        if (
          written.status === "CONFLICT" ||
          written.status === "SLOT_UNAVAILABLE"
        )
          return fail(reply, 409, written.status);
        if (written.status === "PENDING") continue;
        if (!(await syncIntent(written.intent)))
          return fail(reply, 502, "INTENT_SYNC_FAILED");
        reply.header("Cache-Control", "no-store");
        return citizenIntent(written.intent);
      }
      return fail(reply, 502, "INTENT_SYNC_FAILED");
    },
  );

  app.post<{
    Body: {
      challenge_ref: string;
      consent_request_id: string;
      verification_request_id: string;
      workflow_id: string;
      operation: string;
      policy_version: string;
      required_claims: string[];
      expires_at?: string;
      verification_method?: "sd_jwt_demo" | "assisted_manual";
      cross_device?: true;
    };
  }>(
    "/verifications/challenges",
    {
      onRequest: requireGateway,
      bodyLimit: 4096,
      schema: {
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["nonce", "audience", "expires_at"],
            properties: {
              nonce: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
              audience: { type: "string" },
              expires_at: { type: "string", format: "date-time" },
              request_uri: { type: "string" },
              openid4vp_uri: { type: "string" },
              state: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
            },
          },
        },
        querystring: emptyQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: [
            "challenge_ref",
            "consent_request_id",
            "verification_request_id",
            "workflow_id",
            "operation",
            "policy_version",
            "required_claims",
          ],
          properties: {
            challenge_ref: uuidSchema,
            consent_request_id: uuidSchema,
            verification_request_id: uuidSchema,
            workflow_id: uuidSchema,
            operation: { type: "string", maxLength: 64 },
            policy_version: { type: "string", maxLength: 32 },
            required_claims: {
              type: "array",
              maxItems: 16,
              items: { type: "string", maxLength: 64 },
            },
            expires_at: { type: "string", format: "date-time", maxLength: 40 },
            verification_method: { enum: ["sd_jwt_demo", "assisted_manual"] },
            cross_device: { const: true },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body;
      if (body.cross_device && body.verification_method === "assisted_manual")
        return fail(reply, 422, "VALIDATION_ERROR");
      const claims = new Set(body.required_claims);
      if (
        body.operation !== operation ||
        body.policy_version !== config.policyVersion ||
        claims.size !== body.required_claims.length ||
        claims.size !== requiredClaims.size ||
        body.required_claims.some((claim) => !requiredClaims.has(claim))
      )
        return fail(reply, 422, "VALIDATION_ERROR");
      // The consent's end. Date cuts microseconds, so it never rounds past it.
      const notAfter =
        body.expires_at === undefined ? undefined : new Date(body.expires_at);
      if (notAfter && !(notAfter > clock()))
        return fail(reply, 422, "VALIDATION_ERROR");
      const challengeRef = body.challenge_ref;
      const issued = await challenges.issue(challengeRef, notAfter);
      const cross = body.cross_device
        ? await requestIssuer.issue(issued.nonce, issued.expiresAt)
        : undefined;
      if (body.cross_device && !cross)
        return fail(reply, 503, "GATEWAY_UNAVAILABLE");
      const saved = await repository.saveBinding({
        challengeRef,
        nonceSha256: sha256(issued.nonce),
        consentRequestId: body.consent_request_id,
        verificationRequestId: body.verification_request_id,
        workflowId: body.workflow_id,
        operation: body.operation,
        policyVersion: body.policy_version,
        requiredClaims: [...config.requiredClaims],
        verificationMethod: body.verification_method ?? "sd_jwt_demo",
        ...(cross ? { stateSha256: cross.stateSha256 } : {}),
      });
      if (!saved) {
        if (cross) requestStore.remove(cross.requestId);
        return fail(reply, 409, "NONCE_REPLAY");
      }
      return {
        nonce: issued.nonce,
        audience: config.verifierId,
        expires_at: issued.expiresAt.toISOString(),
        ...(cross
          ? {
              request_uri: cross.requestUri,
              openid4vp_uri: openid4vpUri(config.verifierId, cross.requestUri),
              state: cross.state,
            }
          : {}),
      };
    },
  );

  async function deliverReceipt(token: string): Promise<boolean> {
    try {
      const response = await fetchImpl(config.gatewayReceiptUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${config.serviceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ receipt: token }),
        signal: AbortSignal.timeout(10000),
      });
      await response.body?.cancel();
      return response.ok && !response.redirected;
    } catch {
      return false;
    }
  }

  app.post<{
    Body: { challenge_ref: string; presentation: string; state?: string };
  }>(
    "/verifications/presentations",
    {
      bodyLimit: 65536,
      schema: {
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["result"],
            properties: { result: { enum: ["VERIFIED", "REJECTED"] } },
          },
        },
        querystring: emptyQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["challenge_ref", "presentation"],
          properties: {
            challenge_ref: uuidSchema,
            presentation: { type: "string", minLength: 1, maxLength: 60000 },
            state: { type: "string", maxLength: 255 },
          },
        },
      },
    },
    async (request, reply) => {
      const { challenge_ref: challengeRef, presentation } = request.body;
      const binding = await repository.findBinding(challengeRef);
      if (!binding) return fail(reply, 409, "NONCE_REPLAY");
      if (
        binding.stateSha256 !== undefined &&
        (typeof request.body.state !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(request.body.state) ||
          !/^[0-9a-f]{64}$/.test(binding.stateSha256) ||
          !timingSafeEqual(
            Buffer.from(sha256(request.body.state), "hex"),
            Buffer.from(binding.stateSha256, "hex"),
          ))
      )
        return fail(reply, 422, "STATE_MISMATCH");
      // An assisted request completes only through the officer route; a
      // presentation never consumes it.
      if (binding.verificationMethod === "assisted_manual")
        return fail(reply, 409, "NONCE_REPLAY");
      // ADR-013: only a caller holding the nonce may consume (ISSUE-012), and
      // consumption precedes verification so it never runs on a reusable challenge.
      const nonce = presentationNonce(presentation);
      if (nonce === undefined || !matchesNonce(nonce, binding.nonceSha256))
        return fail(reply, 409, "NONCE_REPLAY");
      // Fetched before consumption, so an outage leaves the challenge usable.
      const issuer = credentialIssuer(presentation);
      const statusUrl =
        issuer !== undefined && Object.hasOwn(config.statusListUrls, issuer)
          ? config.statusListUrls[issuer]
          : undefined;
      const statusToken = await fetchStatusList(fetchImpl, statusUrl);
      if (statusUrl !== undefined && statusToken === "")
        return fail(reply, 503, "STATUS_UNAVAILABLE");
      const now = clock();
      const consumed = await challenges.consumeHash(
        config.verifierId,
        binding.nonceSha256,
        now,
      );
      if (!consumed.ok || consumed.requestRef !== binding.challengeRef)
        return fail(reply, 409, "NONCE_REPLAY");
      await repository.markBindingConsumed(binding.challengeRef);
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
      await repository.recordReceipt(
        {
          receiptRef,
          serviceSubjectRef,
          workflowId: binding.workflowId,
          operation: binding.operation,
          result,
        },
        verification.ok
          ? { serviceSubjectRef, claims: verification.claims }
          : undefined,
      );
      if (!(await deliverReceipt(token)))
        return fail(reply, 502, "RECEIPT_DELIVERY_FAILED");
      return { result };
    },
  );

  // Assisted manual registration (ADR-034). The officer route is registered only
  // when an officer secret is configured, and no citizen, agent or gateway token
  // matches it. It enters no identity claim anywhere: the receipt says only that
  // an officer completed the request, at the assisted_unverified level.
  if (config.officerTokenSha256 !== undefined) {
    const expectedOfficerHash = Buffer.from(config.officerTokenSha256, "hex");
    const requireOfficer = async (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      const match = /^Bearer (sgo_[A-Za-z0-9_-]{43})$/.exec(
        request.headers.authorization ?? "",
      );
      const presented = Buffer.from(sha256(match?.[1] ?? ""), "hex");
      if (!match || !timingSafeEqual(presented, expectedOfficerHash))
        return fail(reply, 401, "UNAUTHENTICATED");
      return undefined;
    };
    app.post<{
      Body: { challenge_ref: string; outcome: "VERIFIED" | "REJECTED" };
    }>(
      "/officer/registrations/complete",
      {
        onRequest: requireOfficer,
        bodyLimit: 1024,
        schema: {
          response: {
            ...errors,
            200: {
              type: "object",
              additionalProperties: false,
              required: ["result", "verification_method", "assurance_level"],
              properties: {
                result: { enum: ["VERIFIED", "REJECTED"] },
                verification_method: { const: "assisted_manual" },
                assurance_level: { const: "assisted_unverified" },
              },
            },
          },
          querystring: emptyQuery,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["challenge_ref", "outcome"],
            properties: {
              challenge_ref: uuidSchema,
              outcome: { enum: ["VERIFIED", "REJECTED"] },
            },
          },
        },
      },
      async (request, reply) => {
        const { challenge_ref: challengeRef, outcome } = request.body;
        const binding = await repository.findBinding(challengeRef);
        if (!binding || binding.verificationMethod !== "assisted_manual")
          return fail(reply, 404, "NOT_FOUND");
        const now = clock();
        const consumed = await challenges.consumeHash(
          config.verifierId,
          binding.nonceSha256,
          now,
        );
        if (!consumed.ok || consumed.requestRef !== binding.challengeRef)
          return fail(reply, 409, "CONFLICT");
        await repository.markBindingConsumed(binding.challengeRef);
        const serviceSubjectRef = randomUUID();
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
            result: outcome,
            verificationMethod: "assisted_manual",
          },
          now,
        );
        await repository.recordReceipt({
          receiptRef,
          serviceSubjectRef,
          workflowId: binding.workflowId,
          operation: binding.operation,
          result: outcome,
        });
        if (!(await deliverReceipt(token)))
          return fail(reply, 502, "RECEIPT_DELIVERY_FAILED");
        return {
          result: outcome,
          verification_method: "assisted_manual" as const,
          assurance_level: "assisted_unverified" as const,
        };
      },
    );
  }

  app.post<{ Body: { authorization: string } }>(
    "/operations/execute",
    {
      onRequest: requireGateway,
      schema: {
        response: {
          ...errors,
          200: {
            oneOf: [
              ...operationOutcomes,
              {
                type: "object",
                additionalProperties: false,
                required: ["status", "code"],
                properties: {
                  status: { const: "FAILED" },
                  code: { const: missingForm.code },
                },
              },
            ],
          },
        },
        querystring: emptyQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["authorization"],
          properties: {
            authorization: { type: "string", minLength: 1, maxLength: 4096 },
          },
        },
      },
    },
    async (request, reply) => {
      const authorization = await verifyAuthorization(
        request.body.authorization,
        config.gatewayPublicJwk,
        config.serviceId,
        operation,
        clock(),
      );
      if (!authorization) return fail(reply, 403, "INVALID_AUTHORIZATION");
      const receipt = await repository.findReceipt(authorization.receiptRef);
      if (
        !receipt ||
        receipt.result !== "VERIFIED" ||
        receipt.serviceSubjectRef !== authorization.serviceSubjectRef ||
        receipt.workflowId !== authorization.workflowId ||
        receipt.operation !== authorization.operation
      )
        return fail(reply, 403, "INVALID_AUTHORIZATION");
      const intent =
        authorization.intentRef !== null && authorization.intentVersion !== null
          ? await repository.findIntent(
              authorization.intentRef,
              authorization.intentVersion,
            )
          : undefined;
      if (intent && intent.workflowId !== authorization.workflowId)
        return fail(reply, 403, "INVALID_AUTHORIZATION");
      const cached = await repository.findOperation(
        authorization.idempotencyKey,
        authorization.workflowId,
      );
      if (cached) {
        if (
          cached.receiptRef !== receipt.receiptRef ||
          cached.serviceSubjectRef !== receipt.serviceSubjectRef
        )
          return fail(reply, 409, "CONFLICT");
        return cached.status === "SUCCEEDED"
          ? { status: "SUCCEEDED", service_result_ref: cached.serviceResultRef }
          : { status: "FAILED", code: cached.code };
      }
      const latest = await repository.latestIntent(authorization.workflowId);
      if (
        !intent?.syncedAt ||
        !latest ||
        latest.intentRef !== intent.intentRef ||
        latest.version !== intent.version
      )
        return missingForm;
      try {
        const record = await repository.book({
          idempotencyKey: authorization.idempotencyKey,
          receiptRef: receipt.receiptRef,
          serviceSubjectRef: receipt.serviceSubjectRef,
          workflowId: receipt.workflowId,
          slot: intent.slot,
          intentRef: intent.intentRef,
          intentVersion: intent.version,
          expiresAt: authorization.expiresAt,
          now: clock,
        });
        return record.status === "SUCCEEDED"
          ? { status: "SUCCEEDED", service_result_ref: record.serviceResultRef }
          : { status: "FAILED", code: record.code };
      } catch (error) {
        if (error instanceof ReplayConflictError)
          return fail(reply, 409, "CONFLICT");
        if (error instanceof InvalidIntentError) return missingForm;
        if (error instanceof ExpiredAuthorizationError)
          return fail(reply, 403, "INVALID_AUTHORIZATION");
        throw error;
      }
    },
  );

  app.get<{ Querystring: { idempotency_key: string } }>(
    "/operations/status",
    {
      onRequest: requireGateway,
      schema: {
        response: {
          ...errors,
          200: {
            oneOf: [
              ...operationOutcomes,
              {
                type: "object",
                additionalProperties: false,
                required: ["status"],
                properties: { status: { const: "NOT_RECORDED" } },
              },
            ],
          },
        },
        querystring: {
          type: "object",
          additionalProperties: false,
          required: ["idempotency_key"],
          properties: { idempotency_key: uuidSchema },
        },
      },
    },
    async (request) => {
      const record = await repository.findOperation(
        request.query.idempotency_key,
      );
      if (!record) return { status: "NOT_RECORDED" };
      return record.status === "SUCCEEDED"
        ? { status: "SUCCEEDED", service_result_ref: record.serviceResultRef }
        : { status: "FAILED", code: record.code };
    },
  );
  return app;
}
