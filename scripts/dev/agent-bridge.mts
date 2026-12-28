// Local demo only: starts one real agent run and reports its steps, so the
// browser never holds the agent's token.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyError } from "fastify";
import { childEnvironment } from "./environment.mts";
import { venvPython } from "./python-path.mts";

const words = (value: string) => new Set(value.split(" "));

// Copies of the agent's fixed sets (tools.py); a test keeps them equal.
export const TOOLS = words(
  "discover_services get_service_requirements get_alternative_methods create_workflow request_delegation get_workflow request_consent get_consent execute_operation reconcile_operation wait_for_human get_pending_actions invite_participant cancel_workflow get_private_input_link request_operation_approval",
);
export const STATES = words(
  "DRAFT AWAITING_DELEGATION ACTIVE AWAITING_PRIVATE_INPUT AWAITING_CONSENT AWAITING_VERIFICATION AWAITING_OPERATION_APPROVAL READY_FOR_EXECUTION EXECUTING COMPLETED PARTIALLY_COMPLETED CANCELLED FAILED EXPIRED PROPOSED REVOKED RESERVED CONSUMED PENDING APPROVED REJECTED SUPERSEDED NOT_STARTED REQUEST_CREATED AWAITING_PRESENTATION PRESENTATION_RECEIVED VERIFIED AUTHORIZED IN_PROGRESS SUCCEEDED UNKNOWN PENDING_OWNER_APPROVAL",
);
export const CODES = words(
  "VALIDATION_ERROR UNAUTHENTICATED FORBIDDEN NOT_FOUND METHOD_NOT_ALLOWED CONFLICT INTERNAL_ERROR CONSENT_REQUIRED CONSENT_REJECTED CONSENT_EXPIRED GRANT_REQUIRED GRANT_REVOKED GRANT_CONSUMED POLICY_DENIED POLICY_CHANGED CLAIM_NOT_ALLOWED SUBJECT_MISMATCH VERIFIER_MISMATCH INVALID_SIGNATURE UNTRUSTED_ISSUER NONCE_REPLAY CREDENTIAL_EXPIRED PRIVATE_REFERENCE_INVALID SLOT_UNAVAILABLE EXECUTION_UNKNOWN GATEWAY_UNAVAILABLE INVALID_RESPONSE FINAL_STATE_REQUIRED",
);
const RESULTS = words(
  "SUCCEEDED WAITING_FOR_HUMAN PARTIALLY_COMPLETED CANCELLED FAILED EXPIRED FAILED_PROVIDER FAILED_GATEWAY EXECUTION_UNKNOWN FAILED_RUNTIME",
);

const uuid = (value: unknown) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const within = (set: Set<string>) => (value: unknown) =>
  typeof value === "string" && set.has(value);

type Check = (value: unknown) => boolean;
const step = new Map<string, Check>([
  ["type", (value) => value === "step"],
  ["tool", within(TOOLS)],
  ["status", Number.isInteger],
  ["state", within(new Set([...STATES, "WAITING_FOR_HUMAN"]))],
  ["workflow_id", uuid],
  ["grant_id", uuid],
  ["request_id", uuid],
  ["execution_id", uuid],
  ["error", within(CODES)],
]);
const end = new Map<string, Check>([
  ["type", (value) => value === "end"],
  ["result", within(RESULTS)],
]);

export type AgentEvent = Record<string, string | number>;

export function checkedEvent(line: string): AgentEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return;
  }
  if (!value || typeof value !== "object") return;
  const entries = Object.entries(value);
  const type = (value as { type?: unknown }).type;
  const checks = type === "step" ? step : type === "end" ? end : undefined;
  const required = type === "step" ? "tool" : "result";
  if (
    !checks ||
    !Object.hasOwn(value, required) ||
    !entries.every(([key, item]) => checks.get(key)?.(item))
  )
    return;
  return value as AgentEvent;
}

interface Run {
  child: ChildProcess;
  events: AgentEvent[];
  status: "running" | "ended" | "failed";
  done: Promise<void>;
  result?: string;
  workflow?: string;
  cancelKey: string;
}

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

  async function kill(run: Run): Promise<void> {
    if (run.status === "running") run.child.kill();
    await run.done;
  }

  function start(subject: string): Run {
    const provider = env.SVAGRANT_AGENT_PROVIDER || "scripted";
    const child = spawnImpl(
      venvPython(root),
      ["-m", "svagrant_agent.cli", "--events"],
      {
        cwd: root,
        env: {
          ...childEnvironment("agent", {
            ...env,
            SVAGRANT_AGENT_PROVIDER: provider,
            SVAGRANT_AGENT_SUBJECT_REF: subject,
            SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS: "600",
          }),
          PYTHONPATH: resolve(root, "python/agent/src"),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let done!: () => void;
    const run: Run = {
      child,
      events: [],
      status: "running",
      done: new Promise<void>((settle) => (done = settle)),
      cancelKey: randomUUID(),
    };
    // The agent exits 0 or 1 by itself; a signal or any other code is a crash.
    const finish = (code?: number | null, signal?: string | null) => {
      if (run.status !== "running") return;
      const crashed = Boolean(signal) || (code ?? 0) > 1;
      run.status = run.result && !crashed ? "ended" : "failed";
      done();
    };
    child.once("close", finish);
    child.on("error", () => {
      if (child.pid === undefined) finish();
    });
    // Drained and never read: a warning on stderr says nothing about the run.
    child.stderr.resume();
    createInterface({ input: child.stdout }).on("line", (line) => {
      const event = checkedEvent(line);
      if (!event || run.result || line.includes(subject)) return;
      if (event.type === "end") run.result = String(event.result);
      if (event.workflow_id) run.workflow = String(event.workflow_id);
      if (run.events.length < 200) run.events.push(event);
    });
    return run;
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
    runs.set(id, start(subject as string));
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
    await kill(run);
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
    await Promise.all([...runs.values()].map(kill));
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
