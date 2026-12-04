import { createHash, randomBytes } from "node:crypto";
import type { Writable } from "node:stream";

import Fastify, {
  type FastifyRequest,
  type FastifyReply,
  type HookHandlerDoneFunction,
} from "fastify";

import { hashPassword, verifyPassword } from "./passwords.js";
import { activeSession } from "./policy.js";
import type { Repository } from "./repository.js";

export const tokenHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");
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
const string = { type: "string" };
const password = { type: "string", minLength: 1, maxLength: 256 };
// One process-local dummy hash uses the same parameters as real account hashes.
// Every login awaits initialization and performs exactly one password check.
const dummyPasswordHash = hashPassword("wallet-auth-timing-dummy");

function optionalEmptyBody(
  request: FastifyRequest,
  _reply: FastifyReply,
  done: HookHandlerDoneFunction,
) {
  if (request.body === undefined) request.body = {};
  done();
}

export function buildWalletAuthApp(options: {
  repository: Repository;
  now?: () => Date;
  logStream?: Writable;
}) {
  const { repository } = options;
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
  app.setErrorHandler((error, _request, reply) => {
    const code =
      error instanceof Error && "statusCode" in error
        ? error.statusCode
        : undefined;
    const status =
      typeof code === "number" && code >= 400 && code < 500 ? code : 500;
    return reply
      .code(status)
      .send({ error: status === 500 ? "INTERNAL_ERROR" : "INVALID_REQUEST" });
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
      const dummyHash = await dummyPasswordHash;
      const account = await repository.findAccount(request.body.profileId);
      const locked = account?.lockedUntil ? account.lockedUntil > now : false;
      const passwordMatches = await verifyPassword(
        request.body.password,
        account && !locked ? account.passwordHash : dummyHash,
      );
      if (!account || locked)
        return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
      if (!passwordMatches) {
        await repository.recordFailure(account.id, now);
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
      return reply
        .code(201)
        .send({ token, expiresAt: session.expiresAt.toISOString() });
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
      if (!account || (account.lockedUntil && account.lockedUntil > now))
        return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
      if (
        !(await verifyPassword(request.body.password, account.passwordHash))
      ) {
        await repository.recordFailure(account.id, now);
        return reply.code(401).send({ error: "AUTHENTICATION_FAILED" });
      }
      if (!(await repository.reauthenticate(hash!, now)))
        return reply.code(401).send({ error: "SESSION_INVALID" });
      return reply.code(204).send();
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
  return app;
}
