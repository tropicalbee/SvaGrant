import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

import { AUDIT_ROWS, buildChain, RECEIPT_CLAIMS } from "@/trace-data";

import { Diagram } from "./diagram";
import {
  ATTENDANT_POLICY,
  changeRow,
  checkRows,
  keyAction,
  liveRun,
  readPrefs,
  sampleRun,
  stateWord,
  TOOL_OF,
  TOOLS,
  type Trace,
} from "./model";

const read = (path: string) =>
  readFileSync(resolve(import.meta.dirname, "../../../..", path), "utf8")
    .replaceAll("\r\n", "\n")
    .replace(/\n$/, "");

const now = Date.parse("2026-12-29T12:00:00Z");

describe("the sample run", () => {
  test("has one timeline: the title, the calls and created_at agree", async () => {
    const run = await sampleRun(now);
    const made = run.calls[0].received as { created_at: string };
    expect(Date.parse(made.created_at)).toBe(Date.parse(run.started));
    expect(run.title).toMatch(/^Book a visit, 24\sDecember at /);
    expect(run.sample).toBe(true);
    expect(run.calls.filter((call) => call.refused)).toHaveLength(3);
  });

  test("the receipt lasts 900 seconds", () => {
    expect(RECEIPT_CLAIMS.exp - RECEIPT_CLAIMS.iat).toBe(900);
  });

  test("the second policy is the reviewed file", () => {
    expect(ATTENDANT_POLICY).toBe(
      read("policies/demo-attendant/issue_attendant_pass/1.0.0.yaml"),
    );
  });
});

test("the tools listed are the MCP server's", () => {
  const server = read("python/mcp/src/svagrant_mcp/server.py");
  const dict = (name: string) =>
    [
      ...server
        .split(`\n${name} = {\n`)[1]
        .split("\n}")[0]
        .matchAll(/"(\w+)": "(.*)",/g),
    ].map(([, key, value]) => [key, value]);
  expect(TOOLS).toEqual(Object.fromEntries(dict("TOOL_DESCRIPTIONS")));
  // The calls are named after the gateway's methods, where that differs.
  // The page also names calls that have no alias there (create_invitation).
  expect(TOOL_OF).toMatchObject(
    Object.fromEntries(
      dict("TOOL_ALIASES")
        .filter(([tool, call]) => tool !== call)
        .map(([tool, call]) => [call, tool]),
    ),
  );
});

test("a visit with no pass in the end is still booked", () => {
  expect(stateWord("PARTIALLY_COMPLETED")).toBe("Booked");
});

test("a booked visit that was cancelled is not called stopped", () => {
  const lead = (events: string[]) =>
    liveRun(
      {
        workflow_id: "w",
        state: "CANCELLED",
        calls: [],
        audit: events.map((event_type) => ({ event_type })) as never,
        receipts: [],
        truncated: false,
      },
      "2026-12-29T10:00:00Z",
      "Meera",
      now,
    ).lead;
  expect(lead(["VISIT_CANCELLED"])).toBe("Cancelled. 0 calls, 0 refused.");
  expect(lead(["WORKFLOW_CANCELLED"])).toBe("Stopped. 0 calls, 0 refused.");
  // Only a cancelled state can be a cancelled booking.
  expect(stateWord("COMPLETED", true)).toBe("Booked");
});

describe("the audit check", () => {
  test("every untouched row matches", async () => {
    const rows = await buildChain(AUDIT_ROWS);
    expect(await checkRows(rows)).toEqual({ total: rows.length, changed: [] });
  });

  test("a changed row is named, and only that row", async () => {
    const rows = await buildChain(AUDIT_ROWS);
    const altered = changeRow(rows, 7);
    expect(await checkRows(altered)).toEqual({
      total: rows.length,
      changed: [altered[6].chain_seq],
    });
  });

  test("rows that are not next to each other are checked one by one", async () => {
    const rows = await buildChain(AUDIT_ROWS);
    expect((await checkRows([rows[1], rows[5]])).changed).toEqual([]);
  });

  test("a missing reference is hashed as empty, as the gateway does", async () => {
    const rows = await buildChain(AUDIT_ROWS);
    const nulled = rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [k, v === "" ? null : v]),
      ),
    ) as unknown as typeof rows;
    expect((await checkRows(nulled)).changed).toEqual([]);
  });
});

describe("a recorded run", () => {
  const call = (more: object) => ({
    id: "c",
    at: "2026-12-29T09:00:00Z",
    from: "agent",
    name: "request_consent",
    route: "POST /api/v1/consents/request",
    status: 201,
    code: null,
    sent: { operation: "book_appointment" },
    received: { status: "PENDING" },
    rule: "r",
    policy_lines: [[1, 2]],
    ...more,
  });
  const trace = {
    workflow_id: "w",
    state: "COMPLETED",
    calls: [
      call({ id: "1" }),
      call({
        id: "2",
        at: "2026-12-29T09:00:02.500Z",
        from: "citizen",
        status: 409,
        code: "GRANT_CONSUMED",
        received: {},
      }),
      call({
        id: "3",
        from: "attendant",
        name: "verification_receipt",
        route: "POST /api/v1/verifications/receipt",
      }),
    ],
    audit: [],
    receipts: [{ iss: "demo-hospital" }],
  } as unknown as Trace;

  test.each([
    [false, "Booked. 3 calls, 1 refused."],
    [true, "Booked. Of the newest 3 calls, 1 refused."],
  ])("says when older calls are gone (%s)", (truncated, lead) => {
    const run = liveRun(
      { ...trace, truncated },
      "2026-12-29T09:00:00Z",
      "Meera",
      now,
    );
    expect(run.lead).toBe(lead);
    const html = renderToStaticMarkup(
      createElement(Diagram, { run, calls: run.calls, onSelect: () => {} }),
    );
    expect(
      html.includes("Only the newest calls are kept. Older ones are gone."),
    ).toBe(truncated);
  });

  test("takes lanes, times and answers from the calls", () => {
    const run = liveRun(trace, "2026-12-29T09:00:00Z", "Meera", now);
    expect(run.lanes).toEqual(["agent", "gateway", "wallet", "attendant"]);
    expect(run.names.wallet).toBe("Meera’s wallet");
    const [first, second, third] = run.calls;
    expect(first).toMatchObject({
      to: "gateway",
      outcome: "PENDING",
      refused: false,
      seconds: 0,
      mcp: "request_identity_verification",
    });
    expect(second).toMatchObject({
      from: "wallet",
      outcome: "GRANT_CONSUMED",
      refused: true,
      seconds: 2.5,
    });
    expect(second.fix).toBeTruthy();
    expect(second.mcp).toBeUndefined();
    expect(third.policy.file).toContain("issue_attendant_pass");
  });

  test("claims nothing it did not record", () => {
    const run = liveRun(trace, "2026-12-29T09:00:00Z", "Meera", now);
    expect(run.lead).toBe("Booked. 3 calls, 1 refused.");
    expect(run.calls[0].kept).toBeUndefined();
  });
});

describe("keys and panels", () => {
  const key = (name: string, more: object = {}) => ({
    key: name,
    ctrlKey: false,
    altKey: false,
    target: { tagName: "BODY" },
    ...more,
  });
  const place = { overlay: false, detailsOpen: true, onCall: true };

  test("the shortcuts", () => {
    expect(keyAction(key("b", { ctrlKey: true }), place)).toBe("side");
    expect(keyAction(key("I", { ctrlKey: true }), place)).toBe("details");
    expect(keyAction(key("ArrowDown"), place)).toBe("next");
    expect(keyAction(key("ArrowUp"), place)).toBe("previous");
    expect(keyAction(key("Escape"), place)).toBeUndefined();
    expect(keyAction(key("Escape"), { ...place, overlay: true })).toBe("close");
  });

  test("no key is caught while someone types", () => {
    for (const tagName of ["INPUT", "TEXTAREA", "SELECT"])
      for (const event of [
        key("b", { ctrlKey: true, target: { tagName } }),
        key("ArrowDown", { target: { tagName } }),
      ])
        expect(keyAction(event, place)).toBeUndefined();
  });

  test("up and down move calls only from a call", () => {
    expect(
      keyAction(key("ArrowDown"), { ...place, onCall: false }),
    ).toBeUndefined();
  });

  test("widths and states come back, inside their limits", () => {
    expect(readPrefs(null, 1366)).toEqual({
      side: true,
      details: true,
      sideWidth: 264,
      detailsWidth: 420,
    });
    expect(readPrefs(null, 390)).toMatchObject({
      side: false,
      details: false,
    });
    const stored = JSON.stringify({
      side: false,
      details: false,
      sideWidth: 9999,
      detailsWidth: 1,
    });
    expect(readPrefs(stored, 1366)).toEqual({
      side: false,
      details: false,
      sideWidth: 400,
      detailsWidth: 340,
    });
    expect(readPrefs("{broken", 1366).side).toBe(true);
  });
});
