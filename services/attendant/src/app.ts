import {
  verifyAuthorization,
  verifyAndSign,
  deliverReceipt,
  sha256,
  type ChallengeIssuer,
} from "../../../packages/service-kit/src/index.js";
import { timingSafeEqual } from "node:crypto";
import type { Writable } from "node:stream";

import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";

import { operation, type AttendantConfig } from "./config.js";

import { ExpiredAuthorizationError, type Repository } from "./repository.js";

export type { AttendantConfig } from "./config.js";

export interface AttendantAppOptions {
  config: AttendantConfig;
  repository: Repository;
  challenges: ChallengeIssuer;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  logStream?: Writable;
}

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
      code: { const: "APPOINTMENT_NOT_LINKED" },
    },
  },
];
const messages: Record<string, string> = {
  UNAUTHENTICATED: "Authentication required.",
  VALIDATION_ERROR: "Invalid request.",
  NOT_FOUND: "Not found.",
  CONFLICT: "Conflict.",
  NONCE_REPLAY: "Challenge is not usable.",
  INVALID_AUTHORIZATION: "Operation authorization refused.",
  RECEIPT_DELIVERY_FAILED: "Receipt could not be delivered.",
  INTERNAL_ERROR: "Internal error.",
  INVALID_REQUEST: "Invalid request.",
  STATUS_UNAVAILABLE: "Credential status is unavailable.",
};

function fail(reply: FastifyReply, status: number, code: string) {
  return reply.code(status).send({ error: { code, message: messages[code] } });
}

export function buildAttendantApp(options: AttendantAppOptions) {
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
      throw new Error("Invalid attendant clock");
    return new Date(value);
  };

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
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body;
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
      const saved = await repository.saveBinding({
        challengeRef,
        nonceSha256: sha256(issued.nonce),
        consentRequestId: body.consent_request_id,
        verificationRequestId: body.verification_request_id,
        workflowId: body.workflow_id,
        operation: body.operation,
        policyVersion: body.policy_version,
        requiredClaims: [...config.requiredClaims],
      });
      if (!saved) return fail(reply, 409, "NONCE_REPLAY");
      return {
        nonce: issued.nonce,
        audience: config.verifierId,
        expires_at: issued.expiresAt.toISOString(),
      };
    },
  );

  app.post<{ Body: { challenge_ref: string; presentation: string } }>(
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
          },
        },
      },
    },
    async (request, reply) => {
      const { challenge_ref: challengeRef, presentation } = request.body;
      const binding = await repository.findBinding(challengeRef);
      if (!binding) return fail(reply, 409, "NONCE_REPLAY");
      const outcome = await verifyAndSign(presentation, binding, {
        config,
        challenges,
        fetchImpl,
        clock,
        markConsumed: (ref) => repository.markBindingConsumed(ref),
      });
      if (!outcome.ok) return fail(reply, outcome.status, outcome.code);
      // Verified fields only: the attendant never keeps a claim value.
      await repository.recordReceipt(outcome.receipt);
      if (!(await deliverReceipt(outcome.token, config, fetchImpl)))
        return fail(reply, 502, "RECEIPT_DELIVERY_FAILED");
      return { result: outcome.receipt.result };
    },
  );

  app.post<{ Body: { authorization: string } }>(
    "/operations/execute",
    {
      onRequest: requireGateway,
      schema: {
        response: { ...errors, 200: { oneOf: operationOutcomes } },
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
      // Policy requires_linked_appointment: no link, no pass.
      const appointmentRef = await repository.findAppointmentLink(
        receipt.workflowId,
      );
      try {
        const record = await repository.issuePass({
          idempotencyKey: authorization.idempotencyKey,
          workflowId: receipt.workflowId,
          receiptRef: receipt.receiptRef,
          serviceSubjectRef: receipt.serviceSubjectRef,
          appointmentRef,
          expiresAt: authorization.expiresAt,
          now: clock,
        });
        return record.status === "SUCCEEDED"
          ? { status: "SUCCEEDED", service_result_ref: record.serviceResultRef }
          : { status: "FAILED", code: record.code };
      } catch (error) {
        if (error instanceof ExpiredAuthorizationError)
          return fail(reply, 403, "INVALID_AUTHORIZATION");
        throw error;
      }
    },
  );

  // The gateway links a workflow to an opaque appointment reference it minted. Nothing about
  // the patient, the department or the hospital booking reaches this route (PRIV-10).
  app.post<{ Body: { workflow_id: string; appointment_ref: string } }>(
    "/appointments/links",
    {
      onRequest: requireGateway,
      bodyLimit: 1024,
      schema: {
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["status"],
            properties: { status: { const: "LINKED" } },
          },
        },
        querystring: emptyQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["workflow_id", "appointment_ref"],
          properties: {
            workflow_id: uuidSchema,
            appointment_ref: uuidSchema,
          },
        },
      },
    },
    async (request, reply) => {
      const outcome = await repository.linkAppointment(
        request.body.workflow_id,
        request.body.appointment_ref,
      );
      return outcome === "LINKED"
        ? { status: "LINKED" }
        : fail(reply, 409, "CONFLICT");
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
