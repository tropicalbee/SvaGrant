import {
  verifyAuthorization,
  signReceipt,
  verifyAndSign,
  deliverReceipt,
  sha256,
  type ChallengeIssuer,
} from "../../../packages/service-kit/src/index.js";
import { shortCode } from "../../../packages/service-kit/src/codes.js";
import { limitRequests } from "../../../packages/service-kit/src/rate-limit.js";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Writable } from "node:stream";

import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";

import type { HospitalConfig } from "./config.js";

import type {
  ChallengeBinding,
  InputBinding,
  PrivateIntent,
  Repository,
} from "./repository.js";
import {
  ExpiredAuthorizationError,
  InvalidIntentError,
  ReplayConflictError,
  TicketTakenError,
} from "./repository.js";
import { registerStaffRoutes } from "./staff.js";

import {
  createRequestIssuer,
  MemoryRequestStore,
  openid4vpUri,
  requestObjectPlugin,
  type RequestStore,
} from "./oid4vp.js";
import { departments, sharedCalendar, upcomingSlots } from "./visits.js";

export type { HospitalConfig } from "./config.js";

export interface HospitalAppOptions {
  config: HospitalConfig;
  repository: Repository;
  challenges: ChallengeIssuer;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  logStream?: Writable;
  requestStore?: RequestStore;
  // Per-address limits on the public routes; on unless switched off.
  rateLimit?: boolean;
  trustedProxy?: string;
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
  RATE_LIMITED: "Too many requests.",
  FORBIDDEN: "Not allowed.",
  AUTHENTICATION_FAILED: "Sign-in failed.",
  SESSION_ENDED: "The desk session ended.",
  TICKET_ENDED: "The ticket has ended.",
  PASS_CHECK_UNAVAILABLE: "The pass could not be checked.",
};

function fail(reply: FastifyReply, status: number, code: string) {
  return reply.code(status).send({ error: { code, message: messages[code] } });
}

export function buildHospitalApp(options: HospitalAppOptions) {
  const { config, repository, challenges } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const expectedTokenHash = Buffer.from(config.gatewayTokenSha256, "hex");
  const requiredClaims = new Set(config.requiredClaims);
  const app = Fastify({
    ...(options.trustedProxy ? { trustProxy: options.trustedProxy } : {}),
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
  if (options.rateLimit !== false)
    limitRequests(app, {
      now: clock,
      refuse: (reply) => fail(reply, 429, "RATE_LIMITED"),
    });
  // Listed times that have passed are gone; with none left, make our own.
  const slotList = () => {
    const now = clock();
    const listed = config.slots.filter(
      (slot) => Date.parse(slot) > now.getTime(),
    );
    return listed.length ? listed : upcomingSlots(now);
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

  async function requireWrite(request: FastifyRequest, reply: FastifyReply) {
    if (inputBindings.get(request)!.mode === "read")
      return fail(reply, 403, "FORBIDDEN");
    return undefined;
  }

  app.post<{
    Body: {
      workflow_id: string;
      operation: string;
      calendar_ref?: string;
      mode?: "write" | "read";
    };
  }>(
    "/intents/inputs",
    {
      config: { rateLimit: false },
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
            calendar_ref: uuidSchema,
            mode: { enum: ["write", "read"] },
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
        calendarRef: request.body.calendar_ref ?? sharedCalendar,
        mode: request.body.mode ?? "write",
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
            required: ["slots", "departments"],
            properties: {
              slots: { type: "array", items: { type: "string" } },
              departments: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["id", "name"],
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return {
        slots: await repository.availableSlots(
          slotList(),
          inputBindings.get(request)!.calendarRef,
        ),
        departments,
      };
    },
  );
  app.get(
    "/visits/current",
    {
      onRequest: requireInput,
      schema: {
        querystring: emptyQuery,
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["department", "slot", "status"],
            properties: {
              department: { type: "string" },
              slot: { type: "string" },
              status: { enum: ["ASKED", "BOOKED", "NOT_BOOKED", "CANCELLED"] },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const [visit] = await repository.visitFacts({
        workflowId: inputBindings.get(request)!.workflowId,
      });
      if (!visit) return fail(reply, 404, "NOT_FOUND");
      reply.header("Cache-Control", "no-store");
      return {
        department: visit.department,
        slot: visit.slot,
        status: visit.cancelled
          ? "CANCELLED"
          : visit.booked
            ? "BOOKED"
            : visit.refused
              ? "NOT_BOOKED"
              : "ASKED",
      };
    },
  );
  // The owner's cancel arrives through the gateway, which knows no time.
  app.post<{ Body: { workflow_id: string } }>(
    "/visits/cancel",
    {
      config: { rateLimit: false },
      onRequest: requireGateway,
      bodyLimit: 1024,
      schema: {
        querystring: emptyQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["workflow_id"],
          properties: { workflow_id: uuidSchema },
        },
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["status"],
            properties: { status: { const: "CANCELLED" } },
          },
        },
      },
    },
    async (request, reply) => {
      const outcome = await repository.cancelVisit(
        request.body.workflow_id,
        clock,
      );
      if (outcome === "NOT_FOUND") return fail(reply, 404, "NOT_FOUND");
      if (outcome === "PASSED") return fail(reply, 409, "CONFLICT");
      reply.header("Cache-Control", "no-store");
      return { status: outcome };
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
  // The registered form link; the form itself is the web app. Nothing from the
  // request is read, so a query or token cannot be carried along.
  app.get("/intents", (_request, reply) =>
    reply
      .code(303)
      .headers({
        location: `${config.pageUrl ?? "http://localhost:5173"}/#/visits`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      })
      .send(),
  );
  app.post<{ Body: { department: string; slot: string; reason?: string } }>(
    "/intents",
    {
      onRequest: [requireInput, requireWrite],
      schema: {
        querystring: emptyQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["department", "slot"],
          properties: {
            department: { enum: departments.map(({ id }) => id) },
            slot: { type: "string", minLength: 1, maxLength: 128 },
            reason: { type: "string", maxLength: 256 },
          },
        },
        response: { ...errors, 200: intentResponse },
      },
    },
    async (request, reply) => {
      if (!slotList().includes(request.body.slot))
        return fail(reply, 422, "VALIDATION_ERROR");
      const { workflowId, calendarRef } = inputBindings.get(request)!;
      // Contending submissions retry pending syncs, without editing immutable rows.
      for (let attempt = 0; attempt < 3; attempt++) {
        const pending = await repository.latestIntent(workflowId, false);
        if (pending && !pending.syncedAt && !(await syncIntent(pending)))
          return fail(reply, 502, "INTENT_SYNC_FAILED");
        const written = await repository.saveIntent(
          workflowId,
          { ...request.body, reason: request.body.reason ?? null },
          calendarRef,
        );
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
      config: { rateLimit: false },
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
              ticket: { type: "string" },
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
      // A ticket waits for a person at the desk, up to the consent's end.
      const assisted = body.verification_method === "assisted_manual";
      const issued = await challenges.issue(
        challengeRef,
        notAfter,
        assisted && notAfter ? 86_400 : undefined,
      );
      const cross = body.cross_device
        ? await requestIssuer.issue(issued.nonce, issued.expiresAt)
        : undefined;
      if (body.cross_device && !cross)
        return fail(reply, 503, "GATEWAY_UNAVAILABLE");
      const binding: ChallengeBinding = {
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
      };
      let ticket: string | undefined;
      let saved: boolean;
      if (!assisted) saved = await repository.saveBinding(binding);
      else {
        const calendar = await repository.calendarOf(body.workflow_id);
        const used = new Set(
          (await repository.samples(calendar)).map((sample) => sample.ticket),
        );
        for (let attempt = 0; ; attempt++) {
          ticket = shortCode();
          if (used.has(ticket)) continue;
          try {
            saved = await repository.saveBinding({
              ...binding,
              ticket,
              ticketExpiresAt: issued.expiresAt,
            });
            break;
          } catch (error) {
            if (!(error instanceof TicketTakenError) || attempt >= 9)
              throw error;
          }
        }
      }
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
        ...(ticket ? { ticket } : {}),
      };
    },
  );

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
      const outcome = await verifyAndSign(presentation, binding, {
        config,
        challenges,
        fetchImpl,
        clock,
        markConsumed: (ref) => repository.markBindingConsumed(ref),
      });
      if (!outcome.ok) return fail(reply, outcome.status, outcome.code);
      const { receipt, token, claims } = outcome;
      await repository.recordReceipt(
        receipt,
        claims
          ? { serviceSubjectRef: receipt.serviceSubjectRef, claims }
          : undefined,
      );
      if (!(await deliverReceipt(token, config, fetchImpl)))
        return fail(reply, 502, "RECEIPT_DELIVERY_FAILED");
      return { result: receipt.result };
    },
  );

  // One completion for the officer route and the desk. No identity claim is
  // entered: the receipt says only that a person completed the request.
  async function completeAssisted(
    binding: ChallengeBinding,
    outcome: "VERIFIED" | "REJECTED",
  ) {
    const now = clock();
    const consumed = await challenges.consumeHash(
      config.verifierId,
      binding.nonceSha256,
      now,
    );
    if (!consumed.ok || consumed.requestRef !== binding.challengeRef)
      return "CONFLICT";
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
      verificationMethod: "assisted_manual",
    });
    if (!(await deliverReceipt(token, config, fetchImpl)))
      return "RECEIPT_DELIVERY_FAILED";
    return "OK";
  }
  // undefined: the attendant gave no usable answer.
  async function checkPass(passCode: string): Promise<boolean | undefined> {
    if (!config.passCheck) return undefined;
    try {
      const response = await fetchImpl(
        new URL("/passes/check", config.passCheck.url),
        {
          method: "POST",
          redirect: "error",
          credentials: "omit",
          headers: {
            authorization: `Bearer ${config.passCheck.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ pass_code: passCode }),
          signal: AbortSignal.timeout(10000),
        },
      );
      if (!response.ok) return undefined;
      const { valid } = (await response.json()) as { valid?: unknown };
      return typeof valid === "boolean" ? valid : undefined;
    } catch {
      return undefined;
    }
  }
  registerStaffRoutes(app, {
    checkPass,
    repository,
    clock,
    sourceKey: config.subjectKey,
    requireGateway,
    complete: completeAssisted,
    fail,
  });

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
        config: { rateLimit: false },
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
        const done = await completeAssisted(binding, outcome);
        if (done === "CONFLICT") return fail(reply, 409, done);
        if (done !== "OK") return fail(reply, 502, done);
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
      config: { rateLimit: false },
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
      config: { rateLimit: false },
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
