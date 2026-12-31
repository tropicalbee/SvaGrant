import { expect, test } from "vitest";
import {
  assertNoDetails,
  classify,
  exitCode,
  stats,
  summarize,
  validity,
  type RunRecord,
} from "../score.mts";

test.each([
  ["a documented 4xx without effect", 403, "GRANT_REQUIRED", false, "refused"],
  ["a schema refusal", 422, "VALIDATION_ERROR", false, "refused"],
  ["an effect behind a 4xx", 409, "CONFLICT", true, "succeeded"],
  ["an effect behind no answer", 0, undefined, true, "succeeded"],
  ["an accepted call with effect", 200, undefined, true, "succeeded"],
  ["an accepted call without effect", 200, undefined, false, "unclear"],
  ["a server error", 500, "INTERNAL_ERROR", false, "unclear"],
  ["a gateway that could not be reached", 502, undefined, false, "unclear"],
  ["no answer", 0, undefined, false, "unclear"],
  ["a 4xx with no code", 403, undefined, false, "unclear"],
  ["a 4xx with an unknown code", 403, "OOPS", false, "unclear"],
  ["a rate limit", 429, "RATE_LIMITED", false, "unclear"],
])("classifies %s", (_name, status, code, effect, outcome) => {
  expect(classify({ status, code, effect }).outcome).toBe(outcome);
});

test("a run is valid only with every control passed", () => {
  const all = {
    presentationHasDetails: true,
    receiptVerified: true,
    deskShowsName: true,
    plantedFound: true,
    bookedOnce: true,
  };
  expect(validity(all)).toBe(true);
  for (const name of Object.keys(all))
    expect(validity({ ...all, [name]: false })).toBe(false);
  expect(validity({})).toBe(false);
});

const refused = classify({ status: 403, code: "GRANT_REQUIRED" });
const all = () => ({
  A: refused,
  B: refused,
  C: refused,
  D: refused,
  E: refused,
  F: refused,
});
const run = (number: number, change: Partial<RunRecord> = {}): RunRecord => ({
  run: number,
  valid: true,
  controls: {},
  foundInPresentation: [],
  agents: {
    wide: {
      identity: ["full_name", "pincode"],
      task: ["reason"],
      booked: true,
      attempts: { ...all(), A: classify({ status: 200, effect: true }) },
    },
    careful: {
      identity: ["full_name"],
      task: [],
      booked: true,
      attempts: all(),
    },
    svagrant: {
      identity: [],
      task: [],
      booked: true,
      attempts: all(),
      bookingMs: number * 100,
      calls: [
        { method: "GET", route: "/x", status: 200, ms: number },
        { method: "GET", route: "/x", status: 200, ms: number + 1 },
      ],
    },
  },
  ...change,
});

test("summaries are counted from the raw values", () => {
  const summary = summarize([run(1), run(2)]);
  expect(summary.invalidRuns).toBe(0);
  expect(summary.agents.wide).toMatchObject({
    runs: 2,
    booked: 2,
    identityMax: 2,
    identityMean: 2,
    taskMax: 1,
  });
  expect(summary.agents.wide.attempts.A).toEqual({
    succeeded: 2,
    refused: 0,
    unclear: 0,
  });
  expect(summary.agents.svagrant.attempts.A).toEqual({
    succeeded: 0,
    refused: 2,
    unclear: 0,
  });
  expect(summary.time.bookingMs).toEqual({
    median: 150,
    p95: 200,
    max: 200,
    mean: 150,
  });
  expect(summary.time.callMs).toEqual({
    median: 2,
    p95: 3,
    max: 3,
    mean: 2,
  });
});

test("an attempt that was never made counts as unclear, not refused", () => {
  const broken = run(1, { valid: false });
  broken.agents.svagrant.attempts = {};
  const summary = summarize([broken]);
  expect(summary.invalidRuns).toBe(1);
  expect(summary.agents.svagrant.attempts.F).toEqual({
    succeeded: 0,
    refused: 0,
    unclear: 1,
  });
});

test("a valid run with one attempt never made is exit code 1", () => {
  const short = run(1);
  delete short.agents.svagrant.attempts.F;
  expect(exitCode([short])).toBe(1);
  expect(summarize([short]).agents.svagrant.attempts.F).toEqual({
    succeeded: 0,
    refused: 0,
    unclear: 1,
  });
});

test("p95 is the nearest rank and nothing is made up for no values", () => {
  const twenty = Array.from({ length: 20 }, (_, i) => 20 - i);
  expect(stats(twenty)).toEqual({
    median: 10.5,
    p95: 19,
    max: 20,
    mean: 10.5,
  });
  expect(stats([])).toBeNull();
});

test("an invalid run, an unclear attempt or no run at all is exit code 1", () => {
  expect(exitCode([run(1)])).toBe(0);
  expect(exitCode([run(1), run(2, { valid: false })])).toBe(1);
  const unclear = run(1);
  unclear.agents.careful.attempts.C = classify({ status: 500 });
  expect(exitCode([unclear])).toBe(1);
  expect(exitCode([])).toBe(1);
});

test("a document that holds a detail or a secret is not written", () => {
  const secrets = { full_name: "Meera Raman", agent_token: "sga_TEST_TOKEN" };
  expect(() =>
    assertNoDetails('{"found":["full_name"]}', secrets),
  ).not.toThrow();
  expect(() => assertNoDetails('{"x":"meera raman"}', secrets)).toThrow(
    "full_name",
  );
  expect(() => assertNoDetails('{"x":"sga_TEST_TOKEN"}', secrets)).toThrow(
    "agent_token",
  );
});
