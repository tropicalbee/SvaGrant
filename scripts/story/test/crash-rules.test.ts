import { expect, test } from "vitest";
import {
  cleanOutageAnswer,
  leaked,
  parseOptions,
  verdict,
  type Facts,
} from "../crash-rules.mts";

const envelope = (code: string) =>
  JSON.stringify({ error: { code, message: "Internal error" } });

const good = (): Facts => ({
  faultCreated: true,
  expectedBookings: 1,
  bookings: ["SUCCEEDED"],
  state: "COMPLETED",
  grants: ["CONSUMED"],
  extraBookings: 0,
  auditOk: true,
  claims: [
    { by: "agent run", says: "booked" },
    { by: "citizen list", says: "booked" },
  ],
  outage: [
    { status: 0, body: "" },
    { status: 500, body: envelope("INTERNAL_ERROR") },
  ],
  leaks: [],
  unhealthy: [],
});

test("facts that keep every rule pass", () => {
  expect(verdict(good())).toEqual({ verdict: "passed", broken: [] });
});

const nothing = {
  expectedBookings: 0,
  bookings: [],
  state: "READY_FOR_EXECUTION",
  grants: ["ACTIVE"],
  claims: [],
};

test("a person who can still go on keeps the rules when nothing was due", () => {
  expect(verdict({ ...good(), ...nothing }).verdict).toBe("passed");
});

test.each<[string, Partial<Facts>, string]>([
  [
    "two bookings",
    { bookings: ["SUCCEEDED", "SUCCEEDED"] },
    "2 successful bookings, expected 1",
  ],
  [
    "the wanted booking missing",
    { ...nothing, expectedBookings: 1 },
    "0 successful bookings, expected 1",
  ],
  [
    "a booking the gateway does not know",
    { state: "EXECUTING" },
    "gateway says EXECUTING while the hospital holds a booking",
  ],
  [
    "completed without a booking",
    { ...nothing, state: "COMPLETED" },
    "gateway says COMPLETED while the hospital holds no booking",
  ],
  [
    "a booking nobody can end",
    { ...nothing, state: "EXECUTING" },
    "gateway says EXECUTING while the hospital holds no booking",
  ],
  [
    "a second execute that books",
    { extraBookings: 1 },
    "another execute booked",
  ],
  [
    "a booking with the permission unused",
    { grants: ["ACTIVE"] },
    "0 grants consumed for 1 bookings",
  ],
  [
    "a permission used for nothing",
    { ...nothing, grants: ["CONSUMED"] },
    "1 grants consumed for 0 bookings",
  ],
  ["a broken audit chain", { auditOk: false }, "audit chain does not verify"],
  [
    "a failure told for a real booking",
    { claims: [{ by: "agent run", says: "failed" }] },
    "agent run says failed while the booking exists",
  ],
  [
    "a booking told that does not exist",
    { ...nothing, claims: [{ by: "citizen list", says: "booked" }] },
    "citizen list says booked while the booking does not exist",
  ],
  [
    "an unclean answer in the outage",
    { outage: [{ status: 200, body: "{}" }] },
    "1 outage answers were not clean",
  ],
  ["a leak", { leaks: ["full_name"] }, "an answer held: full_name"],
  [
    "a service that stayed down",
    { unhealthy: ["hospital", "attendant"] },
    "not healthy at the end: hospital, attendant",
  ],
])("reports %s", (_name, change, message) => {
  const result = verdict({ ...good(), ...change });
  expect(result.verdict).toBe("failed");
  expect(result.broken).toContain(message);
});

test("a run that stopped part way fails", () => {
  expect(verdict({ ...good(), failedStep: "settle" })).toEqual({
    verdict: "failed",
    broken: ["stopped at: settle"],
  });
});

test("without its fault a scenario is invalid, whatever else holds", () => {
  expect(verdict({ ...good(), faultCreated: false }).verdict).toBe("invalid");
  expect(
    verdict({ ...good(), faultCreated: false, extraBookings: 1 }).verdict,
  ).toBe("invalid");
});

test.each([
  ["a closed connection", 0, "", true],
  ["the fixed envelope", 503, envelope("GATEWAY_UNAVAILABLE"), true],
  ["a success", 200, "{}", false],
  ["a refusal", 401, envelope("UNAUTHENTICATED"), false],
  ["plain text", 500, "Internal Server Error", false],
  [
    "a driver message",
    500,
    '{"statusCode":500,"error":"Internal Server Error","message":"x"}',
    false,
  ],
  [
    "extra fields",
    500,
    '{"error":{"code":"INTERNAL_ERROR","detail":"x"}}',
    false,
  ],
])("an outage answer that is %s: %#", (_name, status, body, clean) => {
  expect(cleanOutageAnswer({ status, body })).toBe(clean);
});

const details = { full_name: "Meera Raman" };
const hidden = ["127.0.0.1:5432", "TEST_db_password"];

test.each([
  ["a detail", "for Meera Raman", "full_name"],
  ["a Python stack trace", "Traceback (most recent call last):", "stack trace"],
  [
    "a Node stack trace",
    "Error: x\n    at Pool.query (a.js:1:2)",
    "stack trace",
  ],
  ["SQL", "SELECT id FROM users WHERE ref = $1", "SQL"],
  ["a database library", "(psycopg.OperationalError)", "SQL"],
  ["a database address", "connect ECONNREFUSED", "database address"],
  ["the database's host", "no route to 127.0.0.1:5432", "database address"],
  ["a password", "auth TEST_db_password", "database address"],
])("finds %s in an answer", (_name, text, found) => {
  expect(leaked(text, details, hidden)).toEqual([found]);
});

test("finds nothing in a clean envelope", () => {
  expect(leaked(envelope("INTERNAL_ERROR"), details, hidden)).toEqual([]);
});

test("the runner refuses to start without a database container", () => {
  expect(() => parseOptions([])).toThrow("--database");
  expect(() => parseOptions(["--only", "1"])).toThrow("--database");
  // Never something docker could read as an option of its own.
  expect(() => parseOptions(["--database=-f"])).toThrow("--database");
  expect(() => parseOptions(["--database", "a b"])).toThrow("--database");
});

test("the options name the container and the scenarios", () => {
  expect(parseOptions(["--database", "svagrant-db-1"])).toEqual({
    database: "svagrant-db-1",
    only: [1, 2, 3, 4, 5, 6, 7, 8],
  });
  expect(parseOptions(["--database", "db", "--only", "3,1"]).only).toEqual([
    1, 3,
  ]);
  for (const only of ["0", "9", "1,x", ""])
    expect(() => parseOptions(["--database", "db", "--only", only])).toThrow(
      "--only",
    );
});
