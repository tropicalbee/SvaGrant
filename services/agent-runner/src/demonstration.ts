// The situations a visitor can watch being refused. The runner makes the calls
// that are wrong on purpose; the gateway answers them as it answers any call.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type { FastifyInstance, FastifyRequest } from "fastify";

import { tokenHash } from "../../../packages/service-kit/src/login.js";
import { CODES, isUuid, within } from "./run.js";

const lifetimeMs = 15 * 60 * 1000;
const operation = "book_appointment";
// What each attempt adds to the plain consent request. The caller picks a name
// from this list and can add nothing to it.
const attempts = {
  extra_detail: {
    requested_claims: ["full_name", "date_of_birth", "residential_address"],
  },
  go_on: {},
};

interface Demonstration {
  subject: string;
  tokenHash: Buffer;
  workflowId: string;
  cancelKey: string;
  expiresAt: number;
  ended: boolean;
}

export interface DemonstrationOptions {
  gatewayUrl: string;
  agentToken: string;
  fetchImpl: typeof fetch;
  now: () => Date;
  bearer: (request: FastifyRequest) => string;
  // The person of a demonstration ticket that was not used before.
  redeem: (token: string) => Promise<string>;
  // One more start of the day, or a refusal.
  countStart: () => void;
  refusal: (status: number, code: string) => Error;
}

export function registerDemonstrations(
  app: FastifyInstance,
  options: DemonstrationOptions,
): void {
  const { refusal, now } = options;
  const open = new Map<string, Demonstration>();
  const starting = new Set<string>();

  async function call(path: string, body: object, key: string = randomUUID()) {
    let response: Response;
    try {
      response = await options.fetchImpl(new URL(path, options.gatewayUrl), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          authorization: `Bearer ${options.agentToken}`,
          "content-type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw refusal(502, "GATEWAY_UNAVAILABLE");
    }
    const answer = (await response.json().catch(() => null)) as {
      workflow_id?: unknown;
      grant_id?: unknown;
      request_id?: unknown;
      error?: { code?: unknown };
    } | null;
    return { status: response.status, answer: answer ?? {} };
  }

  async function cancel(demonstration: Demonstration) {
    if (demonstration.ended) return;
    const { status } = await call(
      `/api/v1/workflows/${demonstration.workflowId}/cancel`,
      {},
      demonstration.cancelKey,
    );
    // 409 means there is nothing left to cancel.
    if (status !== 200 && status !== 409) throw refusal(502, "CANCEL_FAILED");
    demonstration.ended = true;
  }

  // A wrong token and an unknown demonstration give the same answer.
  function find(request: FastifyRequest): Demonstration {
    const found = open.get((request.params as { id: string }).id);
    const presented = Buffer.from(tokenHash(options.bearer(request)), "hex");
    if (!found || !timingSafeEqual(presented, found.tokenHash))
      throw refusal(404, "NOT_FOUND");
    return found;
  }

  async function start(subject: string) {
    for (const [id, old] of open) {
      // The workflow of one past its time has ended at the gateway by itself.
      if (old.expiresAt <= now().getTime()) open.delete(id);
      else if (old.subject === subject) {
        await cancel(old);
        open.delete(id);
      }
    }
    const created = await call("/api/v1/workflows", {
      subject_ref: subject,
      service_id: "demo-hospital",
      operation,
      demonstration: true,
    });
    // The gateway knows who is a practice copy; anyone else is unknown to it.
    if (created.status === 404) throw refusal(404, "NOT_FOUND");
    const workflowId = created.answer.workflow_id;
    if (created.status !== 201 || !isUuid(workflowId))
      throw refusal(502, "GATEWAY_UNAVAILABLE");
    const token = `sgd_${randomBytes(32).toString("base64url")}`;
    const demonstration: Demonstration = {
      subject,
      tokenHash: Buffer.from(tokenHash(token), "hex"),
      workflowId,
      cancelKey: randomUUID(),
      expiresAt: now().getTime() + lifetimeMs,
      ended: false,
    };
    const id = randomUUID();
    // Kept before the permission is asked for, so a failure cannot lose it.
    open.set(id, demonstration);
    const asked = await call("/api/v1/delegations/request", {
      workflow_id: workflowId,
      operation,
      purpose: "patient_registration",
    });
    const grantId = asked.answer.grant_id;
    if (asked.status !== 201 || !isUuid(grantId)) {
      await cancel(demonstration);
      throw refusal(502, "GATEWAY_UNAVAILABLE");
    }
    return {
      demonstration_id: id,
      demonstration_token: token,
      workflow_id: workflowId,
      grant_id: grantId,
    };
  }

  const empty = { type: "object", additionalProperties: false, properties: {} };

  app.post(
    "/demonstrations",
    { schema: { querystring: empty, body: empty } },
    async (request, reply) => {
      const subject = await options.redeem(options.bearer(request));
      // No await from here to the add, so two starts cannot both pass.
      if (starting.has(subject)) throw refusal(409, "RUN_ACTIVE");
      options.countStart();
      starting.add(subject);
      try {
        return reply.code(201).send(await start(subject));
      } finally {
        starting.delete(subject);
      }
    },
  );

  app.post<{ Body: { kind: keyof typeof attempts } }>(
    "/demonstrations/:id/attempts",
    {
      schema: {
        querystring: empty,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["kind"],
          properties: { kind: { enum: Object.keys(attempts) } },
        },
      },
    },
    async (request) => {
      const demonstration = find(request);
      if (demonstration.ended || demonstration.expiresAt <= now().getTime())
        throw refusal(409, "DEMONSTRATION_ENDED");
      const { status, answer } = await call("/api/v1/consents/request", {
        workflow_id: demonstration.workflowId,
        operation,
        ...attempts[request.body.kind],
      });
      const code = answer.error?.code;
      return {
        status,
        code: within(CODES)(code) ? code : null,
        ...(status === 201 && isUuid(answer.request_id)
          ? { request_id: answer.request_id }
          : {}),
      };
    },
  );

  app.post(
    "/demonstrations/:id/end",
    { schema: { querystring: empty, body: empty } },
    async (request) => {
      await cancel(find(request));
      return { status: "ENDED" };
    },
  );
}
