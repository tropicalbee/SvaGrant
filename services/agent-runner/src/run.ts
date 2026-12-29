// One agent process and the only things about it a browser may see. The demo
// bridge in scripts/dev imports this too, so there is one copy.
import type { ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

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

export const isUuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export const within = (set: Set<string>) => (value: unknown) =>
  typeof value === "string" && set.has(value);

type Check = (value: unknown) => boolean;
const step = new Map<string, Check>([
  ["type", (value) => value === "step"],
  ["tool", within(TOOLS)],
  ["status", Number.isInteger],
  ["state", within(new Set([...STATES, "WAITING_FOR_HUMAN"]))],
  ["workflow_id", isUuid],
  ["grant_id", isUuid],
  ["request_id", isUuid],
  ["execution_id", isUuid],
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

export interface AgentRun {
  child: ChildProcess;
  events: AgentEvent[];
  status: "running" | "ended" | "failed";
  done: Promise<void>;
  result?: string;
  workflow?: string;
}

export function startAgent(options: {
  spawnImpl: typeof spawn;
  python: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  // A line that carries this value is dropped.
  subject: string;
}): AgentRun {
  const child = options.spawnImpl(
    options.python,
    ["-m", "svagrant_agent.cli", "--events"],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let done!: () => void;
  const run: AgentRun = {
    child,
    events: [],
    status: "running",
    done: new Promise<void>((settle) => (done = settle)),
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
    if (!event || run.result || line.includes(options.subject)) return;
    if (event.type === "end") run.result = String(event.result);
    if (event.workflow_id) run.workflow = String(event.workflow_id);
    if (run.events.length < 200) run.events.push(event);
  });
  return run;
}

export async function stopAgent(run: AgentRun): Promise<void> {
  if (run.status === "running") run.child.kill();
  await run.done;
}
