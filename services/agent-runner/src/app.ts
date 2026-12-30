import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Writable } from "node:stream";

import Fastify, { type FastifyError, type FastifyRequest } from "fastify";
import { importJWK, jwtVerify, type JWK } from "jose";

import { tokenHash } from "../../../packages/service-kit/src/login.js";
import { limitRequests } from "../../../packages/service-kit/src/rate-limit.js";
import { registerDemonstrations } from "./demonstration.js";
import { isUuid, startAgent, stopAgent, type AgentRun } from "./run.js";

export interface RunnerOptions {
  gatewayPublicJwk: JWK;
  gatewayUrl: string;
  agentToken: string;
  python: string;
  cwd: string;
  // What every agent process gets; the run's own values are added.
  agentEnv: NodeJS.ProcessEnv;
  runLimit: number;
  runsPerDay: number;
  spawnImpl?: typeof spawn;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  logStream?: Writable;
  rateLimit?: boolean;
  trustedProxy?: string;
}

const runPurposes = ["book_appointment", "issue_attendant_pass"];
// Its ticket starts no agent run, and theirs start no demonstration.
const demonstrationPurposes = ["demonstration"];
const claimNames = new Set(
  "iss aud sub jti purpose workflow_id exp iat nbf".split(" "),
);
// The agent bounds each wait itself; this frees the slot of one that hangs.
const maxRunMs = 30 * 60 * 1000;
const keptRuns = 100;

interface Ticket {
  subject: string;
  jti: string;
  purpose: string;
  workflowId?: string;
  expiresAt: number;
}
interface Run {
  agent: AgentRun;
  tokenHash: Buffer;
  subject: string;
  purpose: string;
  workflowId: string | undefined;
  cancelKey: string;
}

class Refusal extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export function buildRunnerApp(options: RunnerOptions) {
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl ?? fetch;
  const runs = new Map<string, Run>();
  const used = new Map<string, number>();
  let day = "";
  let startedToday = 0;
  let closing = false;
  const app = Fastify({
    ...(options.trustedProxy ? { trustProxy: options.trustedProxy } : {}),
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
        req(request: FastifyRequest) {
          return { method: request.method };
        },
      },
    },
  });
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    const status = error.statusCode ?? 500;
    const code =
      error instanceof Refusal
        ? error.code
        : status === 413
          ? "PAYLOAD_TOO_LARGE"
          : status < 500
            ? "VALIDATION_ERROR"
            : "INTERNAL_ERROR";
    return reply
      .code(error.validation ? 422 : status)
      .send({ error: { code } });
  });
  app.setNotFoundHandler(() => {
    throw new Refusal(404, "NOT_FOUND");
  });
  app.addHook("onRequest", (_request, reply, done) => {
    reply.header("Cache-Control", "no-store");
    done();
  });
  if (options.rateLimit !== false)
    limitRequests(app, {
      now,
      refuse: (reply) =>
        reply.code(429).send({ error: { code: "RATE_LIMITED" } }),
    });

  const bearer = (request: FastifyRequest) =>
    /^Bearer ([A-Za-z0-9_.-]{1,2048})$/.exec(
      request.headers.authorization ?? "",
    )?.[1] ?? "";

  async function ticketOf(
    token: string,
    purposes: string[],
  ): Promise<Ticket | undefined> {
    try {
      const at = now();
      const { payload } = await jwtVerify(
        token,
        await importJWK(options.gatewayPublicJwk, "ES256"),
        {
          algorithms: ["ES256"],
          issuer: "svagrant-gateway",
          audience: "agent-runner",
          typ: "run-ticket+jwt",
          currentDate: at,
          requiredClaims: ["exp", "sub", "jti"],
        },
      );
      const { sub, jti, purpose, workflow_id: workflowId, exp } = payload;
      if (
        payload.aud !== "agent-runner" ||
        !Object.keys(payload).every((name) => claimNames.has(name)) ||
        // At most 60 seconds, plus a little for the gateway's clock.
        exp! - at.getTime() / 1000 > 65 ||
        !isUuid(sub) ||
        typeof jti !== "string" ||
        !jti ||
        jti.length > 64 ||
        typeof purpose !== "string" ||
        !purposes.includes(purpose) ||
        !(workflowId === undefined || isUuid(workflowId)) ||
        (purpose === "issue_attendant_pass" && !workflowId) ||
        (purpose === "demonstration" && workflowId !== undefined)
      )
        return undefined;
      return {
        subject: sub,
        jti,
        purpose,
        ...(workflowId ? { workflowId } : {}),
        expiresAt: exp! * 1000,
      };
    } catch {
      return undefined;
    }
  }

  // A ticket works once. No await after the check of `used`.
  async function redeem(token: string, purposes: string[]): Promise<Ticket> {
    const ticket = await ticketOf(token, purposes);
    const at = now();
    for (const [jti, expiresAt] of used)
      if (expiresAt <= at.getTime() - 5000) used.delete(jti);
    if (!ticket || used.has(ticket.jti))
      throw new Refusal(401, "UNAUTHENTICATED");
    used.set(ticket.jti, ticket.expiresAt);
    return ticket;
  }

  // Agent runs and demonstrations share the cap of one day.
  function countStart(atCapacity = false) {
    const today = now().toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      startedToday = 0;
    }
    if (closing || atCapacity || startedToday >= options.runsPerDay)
      throw new Refusal(503, "DEMO_BUSY");
    startedToday += 1;
  }

  const running = () =>
    [...runs.values()].filter((run) => run.agent.status === "running");

  // A wrong token and an unknown run give the same answer.
  function find(request: FastifyRequest): Run {
    const run = runs.get((request.params as { id: string }).id);
    const presented = Buffer.from(tokenHash(bearer(request)), "hex");
    if (!run || !timingSafeEqual(presented, run.tokenHash))
      throw new Refusal(404, "NOT_FOUND");
    return run;
  }

  const emptyBody = {
    type: "object",
    additionalProperties: false,
    properties: {},
  };
  const noQuery = emptyBody;

  app.get("/healthz", () => ({ status: "ok" }));

  app.post(
    "/runs",
    { schema: { querystring: noQuery, body: emptyBody } },
    async (request, reply) => {
      const ticket = await redeem(bearer(request), runPurposes);
      // No await from here to the insert, so two starts cannot both pass.
      const active = running();
      if (active.some((run) => run.subject === ticket.subject))
        throw new Refusal(409, "RUN_ACTIVE");
      countStart(active.length >= options.runLimit);
      const agent = startAgent({
        spawnImpl: options.spawnImpl ?? spawn,
        python: options.python,
        cwd: options.cwd,
        subject: ticket.subject,
        env: {
          ...options.agentEnv,
          SVAGRANT_AGENT_SUBJECT_REF: ticket.subject,
          SVAGRANT_AGENT_PURPOSE: ticket.purpose,
          ...(ticket.workflowId
            ? { SVAGRANT_AGENT_WORKFLOW_ID: ticket.workflowId }
            : {}),
        },
      });
      const timer = setTimeout(() => void stopAgent(agent), maxRunMs);
      timer.unref();
      void agent.done.then(() => clearTimeout(timer));
      const id = randomUUID();
      const token = `sgr_${randomBytes(32).toString("base64url")}`;
      runs.set(id, {
        agent,
        tokenHash: Buffer.from(tokenHash(token), "hex"),
        subject: ticket.subject,
        purpose: ticket.purpose,
        workflowId: ticket.workflowId,
        cancelKey: randomUUID(),
      });
      for (const [old, run] of runs) {
        if (runs.size <= keptRuns) break;
        if (run.agent.status !== "running") runs.delete(old);
      }
      return reply.code(201).send({ run_id: id, run_token: token });
    },
  );

  app.get<{ Querystring: { after?: string } }>(
    "/runs/:id",
    {
      config: { rateLimit: "poll" },
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            after: { type: "string", pattern: "^[0-9]{1,6}$" },
          },
        },
      },
    },
    (request) => {
      const { agent } = find(request);
      return {
        events: agent.events.slice(Number(request.query.after ?? "0")),
        next: agent.events.length,
        status: agent.status,
      };
    },
  );

  app.post(
    "/runs/:id/stop",
    { schema: { querystring: noQuery, body: emptyBody } },
    async (request) => {
      const run = find(request);
      await stopAgent(run.agent);
      const workflow = run.workflowId ?? run.agent.workflow;
      // A pass run belongs to the invited person: stopping it must not cancel
      // the owner's workflow.
      if (workflow && run.purpose === "book_appointment") {
        let response: Response;
        try {
          response = await fetchImpl(
            new URL(`/api/v1/workflows/${workflow}/cancel`, options.gatewayUrl),
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(10000),
              headers: {
                authorization: `Bearer ${options.agentToken}`,
                "content-type": "application/json",
                "Idempotency-Key": run.cancelKey,
              },
              body: "{}",
            },
          );
        } catch {
          throw new Refusal(502, "GATEWAY_UNAVAILABLE");
        }
        // 409 means there is nothing left to cancel.
        if (!response.ok && response.status !== 409)
          throw new Refusal(502, "CANCEL_FAILED");
      }
      return { status: run.agent.status };
    },
  );

  registerDemonstrations(app, {
    gatewayUrl: options.gatewayUrl,
    agentToken: options.agentToken,
    fetchImpl,
    now,
    bearer,
    redeem: async (token) =>
      (await redeem(token, demonstrationPurposes)).subject,
    countStart: () => countStart(),
    refusal: (status, code) => new Refusal(status, code),
  });

  app.addHook("onClose", async () => {
    closing = true;
    await Promise.all([...runs.values()].map((run) => stopAgent(run.agent)));
  });
  return app;
}
