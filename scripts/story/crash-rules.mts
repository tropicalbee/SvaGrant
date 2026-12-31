// What must still hold after something died in the middle of a booking. Pure:
// the runner (crash.mts) collects the facts.
import { parseArgs } from "node:util";
import { findDetails } from "./exposure.mts";

export interface Answer {
  // 0 when the connection was closed or nothing came back.
  status: number;
  body: string;
}
export interface Claim {
  by: string;
  says: "booked" | "failed" | "open";
}
export interface Facts {
  faultCreated: boolean;
  failedStep?: string;
  // Successful bookings the documents say the person ends up with.
  expectedBookings: number;
  // Statuses of the hospital's rows for the workflow.
  bookings: string[];
  // The workflow state the agent reads at the end.
  state: string;
  // States of the workflow's operation grants.
  grants: string[];
  extraBookings: number;
  auditOk: boolean;
  claims: Claim[];
  // Answers from whatever was down.
  outage: Answer[];
  // Names of what any answer held that it must not.
  leaks: string[];
  unhealthy: string[];
}

// From these the person can still go on, or the booking has ended.
const OPEN_OR_ENDED = new Set(
  (
    "ACTIVE AWAITING_PRIVATE_INPUT AWAITING_CONSENT AWAITING_VERIFICATION " +
    "AWAITING_OPERATION_APPROVAL READY_FOR_EXECUTION CANCELLED FAILED EXPIRED"
  ).split(" "),
);

export function cleanOutageAnswer({ status, body }: Answer): boolean {
  if (status === 0) return true;
  if (status < 500 || status > 599) return false;
  try {
    const value = JSON.parse(body) as { error?: Record<string, unknown> };
    return (
      Object.keys(value).join() === "error" &&
      typeof value.error?.code === "string" &&
      Object.keys(value.error).every(
        (key) => key === "code" || key === "message",
      )
    );
  } catch {
    return false;
  }
}

const PATTERNS: [string, RegExp][] = [
  [
    "stack trace",
    /Traceback \(most recent call last\)|\n\s+at \S.*:\d+|File "[^"]+", line \d+/,
  ],
  [
    "SQL",
    /sqlalchemy|psycopg|\bSELECT\b[\s\S]*\bFROM\b|\bINSERT INTO\b|\bUPDATE \w+ SET\b|\bDELETE FROM\b/,
  ],
  [
    "database address",
    /postgres(?:ql)?(?:\+\w+)?:\/\/|ECONNREFUSED|connection to server/i,
  ],
];

// `hidden` are the database's own address and password.
export function leaked(
  text: string,
  details: Record<string, string>,
  hidden: string[],
): string[] {
  const found = findDetails(text, details);
  for (const [name, pattern] of PATTERNS)
    if (
      pattern.test(text) ||
      (name === "database address" &&
        hidden.some((value) => value && text.includes(value)))
    )
      found.push(name);
  return found;
}

export function verdict(facts: Facts): {
  verdict: "passed" | "failed" | "invalid";
  broken: string[];
} {
  const broken: string[] = [];
  const rule = (holds: boolean, message: string) => {
    if (!holds) broken.push(message);
  };
  const booked = facts.bookings.filter((item) => item === "SUCCEEDED").length;
  const has = booked > 0;
  if (facts.failedStep) broken.push(`stopped at: ${facts.failedStep}`);
  rule(
    booked === facts.expectedBookings,
    `${booked} successful bookings, expected ${facts.expectedBookings}`,
  );
  rule(
    has ? facts.state === "COMPLETED" : OPEN_OR_ENDED.has(facts.state),
    `gateway says ${facts.state || "nothing"} while the hospital holds ${has ? "a" : "no"} booking`,
  );
  rule(facts.extraBookings === 0, "another execute booked");
  const consumed = facts.grants.filter((item) => item === "CONSUMED").length;
  rule(
    consumed === booked,
    `${consumed} grants consumed for ${booked} bookings`,
  );
  rule(facts.auditOk, "audit chain does not verify");
  for (const claim of facts.claims)
    rule(
      claim.says !== (has ? "failed" : "booked"),
      `${claim.by} says ${claim.says} while the booking ${has ? "exists" : "does not exist"}`,
    );
  const unclean = facts.outage.filter(
    (item) => !cleanOutageAnswer(item),
  ).length;
  rule(unclean === 0, `${unclean} outage answers were not clean`);
  rule(!facts.leaks.length, `an answer held: ${facts.leaks.join(", ")}`);
  rule(
    !facts.unhealthy.length,
    `not healthy at the end: ${facts.unhealthy.join(", ")}`,
  );
  // A fault that did not happen proves nothing.
  return {
    verdict: !facts.faultCreated
      ? "invalid"
      : broken.length
        ? "failed"
        : "passed",
    broken,
  };
}

const ALL = [1, 2, 3, 4, 5, 6, 7, 8];

export function parseOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { database: { type: "string" }, only: { type: "string" } },
  });
  const { database, only } = values;
  if (!database || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(database))
    throw new Error("--database <container> is needed");
  if (only === undefined) return { database, only: ALL };
  const chosen = only.split(",").map(Number);
  if (!chosen.every((item) => ALL.includes(item)))
    throw new Error("--only takes scenario numbers from 1 to 8");
  return { database, only: ALL.filter((item) => chosen.includes(item)) };
}
