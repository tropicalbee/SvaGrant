import { expect, test } from "vitest";
import { scanTranscript, type AgentResponse } from "../leak.mts";

test.each<AgentResponse>([
  { body: "TEST_PRIVATE_claim", headers: {} },
  { body: "{}", headers: { "x-private": "TEST_PRIVATE_claim" } },
  {
    body: JSON.stringify({
      nested: JSON.stringify({ value: "TEST_PRIVATE_claim" }),
    }),
    headers: {},
  },
  { body: '{"service_subject_ref":"opaque"}', headers: {} },
])(
  "PRIV-01 detects claim values and prohibited fields in agent transcripts",
  (entry) => {
    expect(() => scanTranscript([entry], ["TEST_PRIVATE_claim"])).toThrow(
      "Agent privacy check failed",
    );
  },
);

test("PRIV-01 accepts a reference-only agent transcript", () => {
  expect(() =>
    scanTranscript(
      [{ body: '{"state":"COMPLETED"}', headers: {} }],
      ["TEST_PRIVATE_claim"],
    ),
  ).not.toThrow();
});

test("PRIV-01 short claim values do not match UUID substrings or HTTP dates", () => {
  expect(() =>
    scanTranscript(
      [
        {
          body: '{"workflow_id":"ab24cdef-0000-4000-8000-000000000000"}',
          headers: { date: "Fri, 04 Dec 2026 12:00:00 GMT" },
        },
      ],
      ["24", "F"],
    ),
  ).not.toThrow();
});

test("PRIV-01 blocks an exact short claim value in a decoded JSON scalar", () => {
  expect(() =>
    scanTranscript(
      [
        {
          body: JSON.stringify({ nested: JSON.stringify({ value: "F" }) }),
          headers: {},
        },
      ],
      ["F"],
    ),
  ).toThrow("Agent privacy check failed");
});

test("PRIV-01 blocks an exact short claim value in a header", () => {
  expect(() =>
    scanTranscript([{ body: "{}", headers: { "x-private": "24" } }], ["24"]),
  ).toThrow("Agent privacy check failed");
});
