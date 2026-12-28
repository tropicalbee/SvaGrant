import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Writable } from "node:stream";

import Fastify, {
  type FastifyRequest,
  type FastifyReply,
  type HookHandlerDoneFunction,
} from "fastify";

import { SignJWT } from "jose";

import {
  loadSourceKey,
  type GatewayConfig,
  type IssuerConfig,
} from "./config.js";
import { createIssuerClient } from "./issuer.js";
import {
  createGatewayClient,
  GatewayRefusal,
  UpstreamError,
} from "./gateway.js";
import { hashPassword, verifyPassword } from "./passwords.js";
import { activeSession, freshReauth } from "./policy.js";
import type { Repository } from "./repository.js";

export type { GatewayConfig } from "./config.js";

export const tokenHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");
const hashSource = (key: string, source: string): string =>
  createHmac("sha256", key).update(source).digest("hex");
const emptyObject = {
  type: "object",
  additionalProperties: false,
  properties: {},
};
const errorSchema = {
  type: "object",
  additionalProperties: false,
  required: ["error"],
  properties: { error: { type: "string" } },
};
const errors = {
  400: errorSchema,
  401: errorSchema,
  403: errorSchema,
  404: errorSchema,
  500: errorSchema,
};
const objectError = {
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
const objectErrors = Object.fromEntries(
  [400, 401, 403, 404, 409, 422, 500, 502].map((status) => [
    status,
    objectError,
  ]),
);
const uuidPattern =
  "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$";
const nullableString = { type: ["string", "null"] };
const string = { type: "string" };
// The gateway-facing routes use the structured error body; earlier routes keep theirs.
const structured = (url: string) =>
  /^\/v1\/(gateway-assertions|consents\/)/.test(url.split("?")[0]!);
const password = { type: "string", minLength: 1, maxLength: 256 };
// One process-local dummy hash uses the same parameters as real account hashes.
// Admitted logins and reauthentications perform one real password check.
const dummyPasswordHash = hashPassword("wallet-auth-timing-dummy");

function optionalEmptyBody(
  request: FastifyRequest,
  _reply: FastifyReply,
  done: HookHandlerDoneFunction,
) {
  if (request.body === undefined) request.body = {};
  done();
}

const requestIdParams = {
  type: "object",
  additionalProperties: false,
  required: ["requestId"],
  properties: { requestId: { type: "string", pattern: uuidPattern } },
};
// The answer of the decision and challenge routes.
const approvalResponses = {
  ...objectErrors,
  200: {
    type: "object",
    additionalProperties: false,
    required: [
      "request_id",
      "status",
      "challenge_ref",
      "nonce",
      "audience",
      "expires_at",
    ],
    properties: {
      request_id: string,
      status: string,
      challenge_ref: nullableString,
      nonce: nullableString,
      audience: nullableString,
      expires_at: nullableString,
      request_uri: string,
      openid4vp_uri: string,
      state: string,
    },
  },
};

export function buildWalletAuthApp(options: {
  repository: Repository;
  sourceKey: string;
  now?: () => Date;
  logStream?: Writable;
  gateway?: GatewayConfig;
  issuer?: IssuerConfig;
}) {
  const { repository } = options;
  const sourceKey = loadSourceKey({
    SVAGRANT_WALLET_SOURCE_KEY: options.sourceKey,
  });
  const passwordChecks = new Map<string, true>();
  const app = Fastify({
    bodyLimit: 1024,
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
        req(request) {
          return { method: request.method };
        },
      },
    },
  });
  function clock() {
    const now = (options.now ?? (() => new Date()))();
    if (!Number.isFinite(now.getTime()))
      throw new Error("Invalid authentication clock");
    return new Date(now);
  }
  function bearer(request: FastifyRequest): string | undefined {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
      request.headers.authorization ?? "",
    );
    return match ? tokenHash(match[1]!) : undefined;
  }
  app.setErrorHandler((error, request, reply) => {
    const code =
      error instanceof Error && "statusCode" in error
        ? error.statusCode
        : undefined;
    const status =
      typeof code === "number" && code >= 400 && code < 500 ? code : 500;
    const label = status === 500 ? "INTERNAL_ERROR" : "INVALID_REQUEST";
    if (structured(request.url))
      return reply.code(status).send({
        error: {
          code: label,
          message: status === 500 ? "Internal error" : "Invalid request",
        },
      });
    return reply.code(status).send({ error: label });
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: "NOT_FOUND" }),
  );

  app.post<{ Body: { profileId: string; password: string } }>(
    "/v1/sessions",
    {
      schema: {
        querystring: emptyObject,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["profileId", "password"],
          properties: {
            profileId: { type: "string", minLength: 1, maxLength: 64 },
            password,
          },
        },
        response: {
          ...errors,
          201: {
            type: "object",
            additionalProperties: false,
            required: ["token", "expiresAt"],
            properties: { token: string, expiresAt: string },
          },
        },
      },
    },
    async (request, reply) => {
      const now = clock();
      const account = await repository.findAccount(request.body.profileId);
      const sourceHash = hashSource(sourceKey, request.ip);
      const pair = account ? `${account.id}:${sourceHash}` : undefined;
      if (pair && passwordChecks.has(pair)) {
        await repository.recordPairFailure(account!.id, sourceHash, now);
        await verifyPassword(request.body.password, await dummyPasswordHash);
        return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
      }
      if (pair) passwordChecks.set(pair, true);
      try {
        const sourceAllowed = account
          ? await repository.sourceAllowed(account.id, sourceHash, now)
          : false;
        const locked = account?.lockedUntil ? account.lockedUntil > now : false;
        const dummyHash = await dummyPasswordHash;
        const passwordMatches = await verifyPassword(
          request.body.password,
          account && !locked && sourceAllowed
            ? account.passwordHash
            : dummyHash,
        );
        if (!account || locked || !sourceAllowed)
          return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
        if (!passwordMatches) {
          await repository.recordFailure(account.id, sourceHash, now);
          return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
        }
        const token = randomBytes(32).toString("base64url");
        const session = await repository.createSession(
          account.id,
          tokenHash(token),
          now,
        );
        if (!session)
          return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
        await repository.clearSource(account.id, sourceHash);
        return reply
          .code(201)
          .send({ token, expiresAt: session.expiresAt.toISOString() });
      } finally {
        if (pair) passwordChecks.delete(pair);
      }
    },
  );

  app.post<{ Body: { password: string } }>(
    "/v1/sessions/reauth",
    {
      schema: {
        querystring: emptyObject,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["password"],
          properties: { password },
        },
        response: { ...errors, 204: { type: "null" } },
      },
    },
    async (request, reply) => {
      const now = clock();
      const hash = bearer(request);
      const session = hash ? await repository.findSession(hash) : undefined;
      if (!activeSession(session, now))
        return reply.code(401).send({ error: "SESSION_INVALID" });
      const account = await repository.findAccountById(session.accountId);
      const sourceHash = hashSource(sourceKey, request.ip);
      const pair = account ? `${account.id}:${sourceHash}` : undefined;
      if (pair && passwordChecks.has(pair)) {
        await repository.recordPairFailure(account!.id, sourceHash, now);
        await verifyPassword(request.body.password, await dummyPasswordHash);
        return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
      }
      if (pair) passwordChecks.set(pair, true);
      try {
        const sourceAllowed = account
          ? await repository.sourceAllowed(account.id, sourceHash, now)
          : false;
        const locked = account?.lockedUntil ? account.lockedUntil > now : false;
        const dummyHash = await dummyPasswordHash;
        const passwordMatches = await verifyPassword(
          request.body.password,
          account && !locked && sourceAllowed
            ? account.passwordHash
            : dummyHash,
        );
        if (!account || locked || !sourceAllowed)
          return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
        if (!passwordMatches) {
          await repository.recordFailure(account.id, sourceHash, now);
          return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
        }
        if (!(await repository.reauthenticate(hash!, now)))
          return reply.code(401).send({ error: "SESSION_INVALID" });
        await repository.clearSource(account.id, sourceHash);
        return reply.code(204).send();
      } finally {
        if (pair) passwordChecks.delete(pair);
      }
    },
  );

  app.get(
    "/v1/sessions/current",
    {
      schema: {
        querystring: emptyObject,
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["profileId", "expiresAt", "reauthenticatedAt"],
            properties: {
              profileId: string,
              expiresAt: string,
              reauthenticatedAt: { type: ["string", "null"] },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const hash = bearer(request);
      const session = hash ? await repository.findSession(hash) : undefined;
      if (!activeSession(session, clock()))
        return reply.code(401).send({ error: "SESSION_INVALID" });
      const account = await repository.findAccountById(session.accountId);
      if (!account) return reply.code(401).send({ error: "SESSION_INVALID" });
      return {
        profileId: account.profileId,
        expiresAt: session.expiresAt.toISOString(),
        reauthenticatedAt: session.reauthenticatedAt?.toISOString() ?? null,
      };
    },
  );

  app.delete(
    "/v1/sessions/current",
    {
      preValidation: optionalEmptyBody,
      schema: {
        querystring: emptyObject,
        body: emptyObject,
        response: { ...errors, 204: { type: "null" } },
      },
    },
    async (request, reply) => {
      const now = clock();
      const hash = bearer(request);
      const session = hash ? await repository.findSession(hash) : undefined;
      if (!activeSession(session, now))
        return reply.code(401).send({ error: "SESSION_INVALID" });
      await repository.revokeSession(hash!, now);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { requestId: string } }>(
    "/v1/approval-requests/:requestId/approve",
    {
      preValidation: optionalEmptyBody,
      schema: {
        querystring: emptyObject,
        body: emptyObject,
        params: {
          type: "object",
          additionalProperties: false,
          required: ["requestId"],
          properties: {
            requestId: {
              type: "string",
              pattern:
                "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$",
            },
          },
        },
        response: {
          ...errors,
          201: {
            type: "object",
            additionalProperties: false,
            required: ["approvalEventId"],
            properties: { approvalEventId: string },
          },
        },
      },
    },
    async (request, reply) => {
      const hash = bearer(request);
      if (!hash) return reply.code(401).send({ error: "SESSION_INVALID" });
      const result = await repository.approve(
        hash,
        request.params.requestId,
        clock(),
      );
      if (!result.ok)
        return reply
          .code(
            result.error === "SESSION_INVALID"
              ? 401
              : result.error === "REQUEST_NOT_FOUND"
                ? 404
                : 403,
          )
          .send({ error: result.error });
      return reply.code(201).send({ approvalEventId: result.approvalEventId });
    },
  );

  const issuer = options.issuer
    ? createIssuerClient(options.issuer)
    : undefined;
  app.post(
    "/v1/credential-offers",
    {
      schema: {
        querystring: emptyObject,
        body: emptyObject,
        response: {
          ...errors,
          502: errorSchema,
          201: {
            type: "object",
            additionalProperties: false,
            required: ["pre_authorized_code", "expires_in"],
            properties: {
              pre_authorized_code: string,
              expires_in: { type: "integer" },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const hash = bearer(request);
      const session = hash ? await repository.findSession(hash) : undefined;
      const now = clock();
      if (!activeSession(session, now))
        return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
      const account = await repository.findAccountById(session.accountId);
      if (!account)
        return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
      if (!freshReauth(session, now))
        return reply.code(403).send({ error: "REAUTH_REQUIRED" });
      try {
        if (!issuer) throw new Error("Issuer unavailable");
        const offer = await issuer.offer(account.profileId);
        return reply.code(201).send(offer);
      } catch {
        return reply.code(502).send({ error: "ISSUER_UNAVAILABLE" });
      }
    },
  );
  if (options.gateway) registerGatewayRoutes(options.gateway);
  return app;

  function registerGatewayRoutes(config: GatewayConfig) {
    const gateway = createGatewayClient(config);
    const fail = (
      reply: FastifyReply,
      status: number,
      code: string,
      message: string,
    ) => reply.code(status).send({ error: { code, message } });
    const upstream = (reply: FastifyReply) =>
      fail(reply, 502, "UPSTREAM_ERROR", "Upstream request failed");
    const invalidSession = (reply: FastifyReply) =>
      fail(reply, 401, "SESSION_INVALID", "Session invalid");
    const stale = (reply: FastifyReply) =>
      fail(reply, 403, "REAUTH_REQUIRED", "Reauthentication required");
    const refused = (reply: FastifyReply, error: unknown) => {
      if (error instanceof GatewayRefusal)
        return fail(reply, error.status, error.code, error.fixedMessage);
      if (error instanceof UpstreamError) return upstream(reply);
      throw error;
    };
    // The account comes only from the bearer session, never from the request.
    async function sessionAccount(request: FastifyRequest) {
      const hash = bearer(request);
      const session = hash ? await repository.findSession(hash) : undefined;
      const now = clock();
      if (!activeSession(session, now)) return undefined;
      return { accountId: session.accountId, session, now };
    }

    app.post(
      "/v1/gateway-assertions",
      {
        preValidation: optionalEmptyBody,
        schema: {
          querystring: emptyObject,
          body: emptyObject,
          response: {
            ...objectErrors,
            200: {
              type: "object",
              additionalProperties: false,
              required: ["assertion"],
              properties: { assertion: string },
            },
          },
        },
      },
      async (request, reply) => {
        const context = await sessionAccount(request);
        if (!context) return invalidSession(reply);
        const iat = Math.floor(context.now.getTime() / 1000);
        const assertion = await new SignJWT(
          context.session.reauthenticatedAt &&
            freshReauth(context.session, context.now)
            ? {
                auth_time: Math.floor(
                  context.session.reauthenticatedAt.getTime() / 1000,
                ),
              }
            : {},
        )
          .setProtectedHeader({ alg: "ES256", kid: config.kid })
          .setIssuer("wallet-auth")
          .setAudience("svagrant-gateway")
          .setSubject(context.accountId)
          .setJti(randomUUID())
          .setIssuedAt(iat)
          .setExpirationTime(iat + 60)
          .sign(config.signingKey);
        return { assertion };
      },
    );

    app.get(
      "/v1/consents/pending",
      {
        schema: {
          querystring: emptyObject,
          response: {
            ...objectErrors,
            200: {
              type: "object",
              additionalProperties: false,
              required: ["items", "next_cursor"],
              properties: {
                items: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: [
                      "request_id",
                      "workflow_id",
                      "service_id",
                      "purpose",
                      "requested_claims",
                      "policy_version",
                      "verifier_challenge_ref",
                      "status",
                      "expires_at",
                      "audience",
                    ],
                    properties: {
                      request_id: string,
                      workflow_id: string,
                      service_id: string,
                      purpose: string,
                      requested_claims: { type: "array", items: string },
                      policy_version: string,
                      verifier_challenge_ref: string,
                      status: string,
                      expires_at: string,
                      audience: string,
                    },
                  },
                },
                next_cursor: nullableString,
              },
            },
          },
        },
      },
      async (request, reply) => {
        const context = await sessionAccount(request);
        if (!context) return invalidSession(reply);
        try {
          return await gateway.pending(context.accountId);
        } catch {
          return upstream(reply);
        }
      },
    );

    app.post<{
      Params: { requestId: string };
      Body: {
        decision: "APPROVED" | "REJECTED";
        approved_claims: string[];
        cross_device?: boolean;
      };
    }>(
      "/v1/consents/:requestId/decision",
      {
        schema: {
          querystring: emptyObject,
          params: requestIdParams,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["decision", "approved_claims"],
            properties: {
              decision: { type: "string", enum: ["APPROVED", "REJECTED"] },
              approved_claims: {
                type: "array",
                maxItems: 32,
                items: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,63}$" },
              },
              cross_device: { type: "boolean" },
            },
          },
          response: approvalResponses,
        },
      },
      async (request, reply) => {
        const context = await sessionAccount(request);
        if (!context) return invalidSession(reply);
        if (
          request.body.decision === "APPROVED" &&
          !freshReauth(context.session, context.now)
        )
          return stale(reply);
        try {
          return await gateway.decide(request.params.requestId, {
            wallet_account_ref: context.accountId,
            wallet_event_ref: randomUUID(),
            decision: request.body.decision,
            approved_claims: request.body.approved_claims,
            ...(request.body.cross_device === true
              ? { cross_device: true as const }
              : {}),
          });
        } catch (error) {
          return refused(reply, error);
        }
      },
    );

    // Re-sends the challenge of an approval whose response was lost.
    app.post<{
      Params: { requestId: string };
      Body: { cross_device?: boolean };
    }>(
      "/v1/consents/:requestId/challenge",
      {
        preValidation: optionalEmptyBody,
        schema: {
          querystring: emptyObject,
          params: requestIdParams,
          body: {
            type: "object",
            additionalProperties: false,
            properties: { cross_device: { type: "boolean" } },
          },
          response: approvalResponses,
        },
      },
      async (request, reply) => {
        const context = await sessionAccount(request);
        if (!context) return invalidSession(reply);
        if (!freshReauth(context.session, context.now)) return stale(reply);
        try {
          return await gateway.reissue(request.params.requestId, {
            wallet_account_ref: context.accountId,
            ...(request.body.cross_device === true
              ? { cross_device: true as const }
              : {}),
          });
        } catch (error) {
          return refused(reply, error);
        }
      },
    );
  }
}
