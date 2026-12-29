import type { Writable } from "node:stream";

import Fastify from "fastify";

import { limitRequests } from "../../../packages/service-kit/src/rate-limit.js";
import { loadIssuerKey } from "./keys.js";
import { registerIssuance } from "./issuance.js";
import { StatusStore, registerStatus } from "./status.js";

export interface IssuerAppOptions {
  keyDirectory: string;
  logStream?: Writable;
  issuer?: string;
  credentialTtlSeconds?: number;
  clock?: () => Date;
  profilesFile?: string;
  statusFile?: string;
  adminSecret?: string;
  offerSecret?: string;
  // Per-address limits on the public routes; on unless switched off.
  rateLimit?: boolean;
  trustedProxy?: string;
}

export async function buildIssuerApp(options: IssuerAppOptions) {
  if (options.offerSecret !== undefined && options.offerSecret.length < 32)
    throw new Error("Invalid issuer offer secret");
  const privateJwk = await loadIssuerKey(options.keyDirectory);
  const statusStore = new StatusStore(options.statusFile);
  const publicJwk = {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
    kid: privateJwk.kid,
    alg: "ES256",
    use: "sig",
  };
  const app = Fastify({
    ...(options.trustedProxy ? { trustProxy: options.trustedProxy } : {}),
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
  app.setErrorHandler((error, _request, reply) => {
    const statusCode =
      error instanceof Error && "statusCode" in error
        ? error.statusCode
        : undefined;
    const validation = error instanceof Error && "validation" in error;
    const status =
      typeof statusCode === "number" &&
      Number.isInteger(statusCode) &&
      statusCode >= 400 &&
      statusCode < 500
        ? statusCode
        : validation
          ? 400
          : 500;
    return reply
      .code(status)
      .send({ error: status === 500 ? "Issuance failed" : "Invalid request" });
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: "Not found" }),
  );
  if (options.rateLimit !== false)
    limitRequests(app, {
      now: options.clock ?? (() => new Date()),
      refuse: (reply) => reply.code(429).send({ error: "RATE_LIMITED" }),
    });
  app.get(
    "/.well-known/jwks.json",
    {
      bodyLimit: 1024,
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {},
        },
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            required: ["keys"],
            properties: {
              keys: {
                type: "array",
                minItems: 1,
                maxItems: 1,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["kty", "crv", "x", "y", "kid", "alg", "use"],
                  properties: {
                    kty: { type: "string", const: "EC" },
                    crv: { type: "string", const: "P-256" },
                    x: { type: "string" },
                    y: { type: "string" },
                    kid: { type: "string", pattern: "^dev-" },
                    alg: { type: "string", const: "ES256" },
                    use: { type: "string", const: "sig" },
                  },
                },
              },
            },
          },
        },
      },
    },
    (_request, reply) => reply.send({ keys: [publicJwk] }),
  );
  app.get("/healthz", () => ({ status: "ok" }));
  const issuer = options.issuer ?? "https://issuer.synthetic.test";
  const clock = options.clock ?? (() => new Date());
  await registerStatus(app, privateJwk, {
    issuer,
    store: statusStore,
    clock,
    ...(options.adminSecret === undefined
      ? {}
      : { adminSecret: options.adminSecret }),
  });
  await registerIssuance(app, privateJwk, {
    statusStore,
    issuer,
    credentialTtlSeconds: options.credentialTtlSeconds ?? 30 * 24 * 60 * 60,
    clock: options.clock ?? (() => new Date()),
    profilesFile: options.profilesFile,
    offerSecret: options.offerSecret,
  });
  return app;
}
