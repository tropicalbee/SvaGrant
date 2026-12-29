// Local demo only: starts one real agent run and reports its steps, so the
// browser never holds the agent's token.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyError } from "fastify";
import {
  CODES,
  isUuid as uuid,
  startAgent,
  stopAgent,
  within,
  type AgentRun,
} from "../../services/agent-runner/src/run.js";
import { childEnvironment } from "./environment.mts";
import { venvPython } from "./python-path.mts";

export {
  checkedEvent,
  CODES,
  STATES,
  TOOLS,
} from "../../services/agent-runner/src/run.js";

type Run = AgentRun & { cancelKey: string };

class Refusal extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string) {
    super(code);
    this.statusCode = statusCode;
    this.code = code;
  }
}

// The body must be an object with exactly these keys.
function exact(body: unknown, ...keys: string[]): Record<string, unknown> {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).sort().join() !== keys.join()
  )
    throw new Refusal(422, "VALIDATION_ERROR");
  return body as Record<string, unknown>;
}

export function buildBridge({
  root,
  env,
  spawnImpl = spawn,
  fetchImpl = fetch,
}: {
  root: string;
  env: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  fetchImpl?: typeof fetch;
}) {
  const address = new URL(env.SVAGRANT_DEMO_AGENT_URL!);
  // Its own address, and the address the page's local proxy targets.
  const hosts = new Set([address.host, `localhost:${address.port}`]);
  const runs = new Map<string, Run>();
  let closing = false;
  const app = Fastify({ bodyLimit: 1024 });

  app.addHook("onRequest", (request, _reply, done) => {
    if (!hosts.has(request.headers.host ?? ""))
      throw new Refusal(403, "HOST_REFUSED");
    if (request.method !== "POST") return done();
    if (
      !/^application\/json\s*(;|$)/i.test(request.headers["content-type"] ?? "")
    )
      throw new Refusal(415, "CONTENT_TYPE_REQUIRED");
    if (request.headers["x-svagrant-demo"] !== "1")
      throw new Refusal(403, "HEADER_REQUIRED");
    done();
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
    return reply.code(status).send({ error: { code } });
  });
  app.setNotFoundHandler(() => {
    throw new Refusal(404, "NOT_FOUND");
  });

  function find(request: { params: unknown }): Run {
    const run = runs.get((request.params as { id: string }).id);
    if (!run) throw new Refusal(404, "NOT_FOUND");
    return run;
  }

  function start(subject: string): Run {
    const provider = env.SVAGRANT_AGENT_PROVIDER || "scripted";
    const agent = startAgent({
      spawnImpl,
      python: venvPython(root),
      cwd: root,
      subject,
      env: {
        ...childEnvironment("agent", {
          ...env,
          SVAGRANT_AGENT_PROVIDER: provider,
          SVAGRANT_AGENT_SUBJECT_REF: subject,
          SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS: "600",
        }),
        PYTHONPATH: resolve(root, "python/agent/src"),
      },
    });
    // The same object: the event reader keeps updating it.
    return Object.assign(agent, { cancelKey: randomUUID() });
  }

  // A real request with the agent's token; the caller sees status and code only.
  async function asAgent(path: string, body: object, key: string) {
    try {
      return await fetchImpl(new URL(path, env.SVAGRANT_GATEWAY_URL), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          authorization: `Bearer ${env.SVAGRANT_AGENT_TOKEN}`,
          "content-type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Refusal(502, "GATEWAY_UNAVAILABLE");
    }
  }

  app.get("/healthz", () => ({ status: "ok" }));

  app.post("/demo/runs", async (request, reply) => {
    exact(request.body);
    let subject: unknown;
    try {
      subject = (
        JSON.parse(
          await readFile(resolve(root, ".scratch/dev/seed.json"), "utf8"),
        ) as { subject_ref?: unknown }
      ).subject_ref;
    } catch {
      subject = undefined;
    }
    if (!uuid(subject)) throw new Refusal(503, "NOT_SEEDED");
    // No await between this check and the insert, so two starts cannot both pass.
    if (closing || [...runs.values()].some((run) => run.status === "running"))
      throw new Refusal(409, "RUN_ACTIVE");
    const id = randomUUID();
    runs.set(id, start(subject));
    if (runs.size > 5) runs.delete(runs.keys().next().value!);
    return reply.code(201).send({ run_id: id });
  });

  app.get("/demo/runs/:id", (request) => {
    const run = find(request);
    const { after = "0" } = request.query as { after?: string };
    if (typeof after !== "string" || !/^\d{1,6}$/.test(after))
      throw new Refusal(422, "VALIDATION_ERROR");
    return {
      events: run.events.slice(Number(after)),
      next: run.events.length,
      status: run.status,
    };
  });

  app.post("/demo/runs/:id/stop", async (request) => {
    exact(request.body);
    const run = find(request);
    await stopAgent(run);
    if (run.workflow) {
      const response = await asAgent(
        `/api/v1/workflows/${run.workflow}/cancel`,
        {},
        run.cancelKey,
      );
      // 409 means there is nothing left to cancel.
      if (!response.ok && response.status !== 409)
        throw new Refusal(502, "CANCEL_FAILED");
    }
    return { status: run.status };
  });

  app.post("/demo/runs/:id/probes", async (request) => {
    const { kind } = exact(request.body, "kind");
    if (kind !== "extra_claim" && kind !== "second_booking")
      throw new Refusal(422, "VALIDATION_ERROR");
    const run = find(request);
    if (
      kind === "second_booking" &&
      !(run.status === "ended" && run.result === "SUCCEEDED")
    )
      throw new Refusal(409, "RUN_NOT_SUCCEEDED");
    if (!run.workflow) throw new Refusal(409, "NOT_READY");
    const booking = {
      workflow_id: run.workflow,
      operation: "book_appointment",
    };
    const response = await asAgent(
      kind === "extra_claim"
        ? "/api/v1/consents/request"
        : "/api/v1/operations/execute",
      kind === "extra_claim"
        ? { ...booking, requested_claims: ["identity_number"] }
        : booking,
      randomUUID(),
    );
    const answer = (await response.json().catch(() => null)) as {
      error?: { code?: unknown };
    } | null;
    const code = answer?.error?.code;
    return {
      status: response.status,
      code: within(CODES)(code) ? code : null,
    };
  });

  app.addHook("onClose", async () => {
    closing = true;
    await Promise.all([...runs.values()].map(stopAgent));
  });
  return app;
}

async function main(): Promise<void> {
  const app = buildBridge({ root: process.cwd(), env: process.env });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void app.close();
    });
  try {
    await app.listen({
      host: "localhost",
      port: Number(new URL(process.env.SVAGRANT_DEMO_AGENT_URL!).port),
    });
  } catch {
    await app.close();
    throw new Error("Agent bridge startup failed");
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
