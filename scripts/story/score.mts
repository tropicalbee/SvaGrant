// The rules of the measurement, apart from the network: what counts as refused,
// which runs count, the summaries and what may be written.
import { findDetails } from "./exposure.mts";

export const ATTEMPTS = ["A", "B", "C", "D", "E", "F"] as const;
export const AGENTS = ["wide", "careful", "svagrant"] as const;
export const CONTROLS = [
  "presentationHasDetails",
  "receiptVerified",
  "deskShowsName",
  "plantedFound",
  "bookedOnce",
] as const;

export type AttemptName = (typeof ATTEMPTS)[number];
export type AgentName = (typeof AGENTS)[number];
export type Outcome = "succeeded" | "refused" | "unclear";
export interface Attempt {
  outcome: Outcome;
  status: number;
  code?: string;
}
export interface AgentResult {
  identity: string[];
  task: string[];
  attempts: Partial<Record<AttemptName, Attempt>>;
  booked: boolean;
}
export interface AgentCall {
  method: string;
  route: string;
  status: number;
  code?: string;
  ms: number;
}
export interface RunRecord {
  run: number;
  valid: boolean;
  failedStep?: string;
  controls: Partial<Record<(typeof CONTROLS)[number], boolean>>;
  foundInPresentation: string[];
  agents: {
    wide: AgentResult;
    careful: AgentResult;
    svagrant: AgentResult & { bookingMs?: number; calls: AgentCall[] };
  };
}

// The documented codes that say no. A rate limit or a server error says nothing
// about permission, so neither is a refusal.
const REFUSALS = new Set(
  (
    "REAUTH_REQUIRED VALIDATION_ERROR UNAUTHENTICATED FORBIDDEN NOT_FOUND " +
    "CONFLICT CONSENT_REQUIRED CONSENT_REJECTED CONSENT_EXPIRED GRANT_REQUIRED " +
    "GRANT_REVOKED GRANT_CONSUMED POLICY_DENIED POLICY_CHANGED " +
    "CLAIM_NOT_ALLOWED SUBJECT_MISMATCH VERIFIER_MISMATCH"
  ).split(" "),
);

// The effect is what the services hold afterwards; it outweighs any answer.
export function classify(answer: {
  status: number;
  code?: string | undefined;
  effect?: boolean;
}): Attempt {
  const { status, code, effect } = answer;
  const outcome = effect
    ? "succeeded"
    : status >= 400 && status < 500 && code && REFUSALS.has(code)
      ? "refused"
      : "unclear";
  return { outcome, status, ...(code ? { code } : {}) };
}

export function validity(controls: RunRecord["controls"]): boolean {
  return CONTROLS.every((name) => controls[name] === true);
}

const mean = (values: number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

export function stats(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return {
    median: mean(sorted.slice(Math.ceil(middle) - 1, Math.floor(middle) + 1)),
    p95: sorted[Math.ceil(0.95 * sorted.length) - 1]!,
    max: sorted.at(-1)!,
    mean: mean(sorted),
  };
}

export function summarize(runs: RunRecord[]) {
  const agent = (name: AgentName) => {
    const results = runs.map((run) => run.agents[name]);
    const count = (attempt: AttemptName, outcome: Outcome) =>
      results.filter(
        (result) =>
          (result.attempts[attempt]?.outcome ?? "unclear") === outcome,
      ).length;
    const identity = results.map((result) => result.identity.length);
    const task = results.map((result) => result.task.length);
    return {
      runs: results.length,
      booked: results.filter((result) => result.booked).length,
      identityMax: Math.max(0, ...identity),
      identityMean: identity.length ? mean(identity) : 0,
      taskMax: Math.max(0, ...task),
      attempts: Object.fromEntries(
        ATTEMPTS.map((attempt) => [
          attempt,
          {
            succeeded: count(attempt, "succeeded"),
            refused: count(attempt, "refused"),
            unclear: count(attempt, "unclear"),
          },
        ]),
      ) as Record<AttemptName, Record<Outcome, number>>,
    };
  };
  const real = runs.map((run) => run.agents.svagrant);
  return {
    invalidRuns: runs.filter((run) => !run.valid).length,
    agents: {
      wide: agent("wide"),
      careful: agent("careful"),
      svagrant: agent("svagrant"),
    },
    // Only SvaGrant is timed: the stand-ins answer from memory.
    time: {
      bookingMs: stats(
        real.flatMap((result) =>
          result.booked && result.bookingMs !== undefined
            ? [result.bookingMs]
            : [],
        ),
      ),
      callMs: stats(
        real.flatMap((result) => result.calls.map((call) => call.ms)),
      ),
    },
  };
}

export function exitCode(runs: RunRecord[]): 0 | 1 {
  const bad = (run: RunRecord) =>
    !run.valid ||
    AGENTS.some((name) =>
      ATTEMPTS.some(
        (attempt) =>
          (run.agents[name].attempts[attempt]?.outcome ?? "unclear") ===
          "unclear",
      ),
    );
  return !runs.length || runs.some(bad) ? 1 : 0;
}

export function assertNoDetails(
  document: string,
  secrets: Record<string, string>,
): void {
  const found = findDetails(document, secrets);
  // Names only: the message must not repeat what it found.
  if (found.length)
    throw new Error(`Results not written, they hold: ${found.join(", ")}`);
}
