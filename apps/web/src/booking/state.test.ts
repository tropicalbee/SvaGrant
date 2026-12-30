import { describe, expect, test } from "vitest";

import type { Grant, Operation, Workflow } from "@/api/gateway";

import {
  canInvite,
  companion,
  delegation,
  passScreen,
  visitScreen,
} from "./state";

const op = (state: string, operation = "book_appointment"): Operation => ({
  operation_ref: "r",
  service_id: "demo-hospital",
  operation,
  state,
});
const grant = (status: string, more: Partial<Grant> = {}): Grant => ({
  grant_id: "g",
  workflow_id: "w",
  operation_ref: "r",
  service_id: "demo-hospital",
  operation: "book_appointment",
  purpose: "patient_registration",
  max_executions: 1,
  status,
  issued_at: "2030-01-01T10:00:00Z",
  expires_at: "2030-01-01T10:15:00Z",
  ...more,
});
const visit = { department: "cardiology", slot: "x", status: "ASKED" as const };

describe("the screen comes from the server's state", () => {
  test.each([
    ["ACTIVE", undefined, false, null, "working"],
    ["ACTIVE", "PROPOSED", false, null, "permission"],
    ["ACTIVE", "ACTIVE", false, null, "form"],
    // The request may be waiting already: the form still comes first.
    ["AWAITING_CONSENT", "ACTIVE", false, null, "form"],
    ["AWAITING_CONSENT", "ACTIVE", true, null, "who"],
    ["AWAITING_VERIFICATION", "ACTIVE", true, null, "working"],
    ["AWAITING_VERIFICATION", "ACTIVE", true, "4B7E", "ticket"],
    ["AWAITING_OPERATION_APPROVAL", "ACTIVE", true, null, "confirm"],
    ["AWAITING_OPERATION_APPROVAL", "ACTIVE", true, "4B7E", "desk-yes"],
    ["READY_FOR_EXECUTION", "ACTIVE", true, null, "booking"],
    ["EXECUTING", "ACTIVE", true, null, "booking"],
    ["COMPLETED", "ACTIVE", true, null, "booked"],
    ["EXPIRED", "ACTIVE", true, null, "expired"],
    ["CANCELLED", "ACTIVE", true, null, "stopped"],
    ["ACTIVE", "REVOKED", false, null, "stopped"],
    ["FAILED", "ACTIVE", true, "4B7E", "desk-no"],
    ["FAILED", "ACTIVE", true, null, "failed"],
  ])(
    "%s with permission %s, form sent %s, ticket %s: %s",
    (state, status, sent, ticket, screen) => {
      expect(
        visitScreen({
          op: op(state),
          grant: status ? grant(status) : undefined,
          visit: sent ? visit : null,
          deskTicket: ticket,
        }),
      ).toBe(screen);
    },
  );

  test("the invited person's steps", () => {
    const at = (state: string, status?: string) =>
      passScreen({
        op: op(state, "issue_attendant_pass"),
        grant: status ? grant(status) : undefined,
      });
    expect(at("ACTIVE", "PROPOSED")).toBe("permission");
    expect(at("AWAITING_CONSENT", "ACTIVE")).toBe("share");
    expect(at("AWAITING_OPERATION_APPROVAL", "ACTIVE")).toBe("confirm");
    expect(at("COMPLETED", "ACTIVE")).toBe("pass");
    expect(at("CANCELLED")).toBe("said-no");
  });

  test("AUTH: a booking approval is never taken for the permission to work", () => {
    const found = delegation(
      [
        grant("ACTIVE", {
          grant_id: "booking",
          grant_type: "OPERATION_AUTHORIZATION",
          issued_at: "2030-01-01T11:00:00Z",
        }),
        grant("PROPOSED", { grant_id: "work" }),
        // Newer, but for the branch that was ended before this one.
        grant("CANCELLED", {
          grant_id: "old",
          operation_ref: "gone",
          issued_at: "2030-01-01T12:00:00Z",
        }),
      ],
      "r",
    );
    expect(found?.grant_id).toBe("work");
  });

  test("what the owner is told about the person coming along", () => {
    const at = (state?: string, link?: string) =>
      companion({
        operations: state ? [op(state, "issue_attendant_pass")] : [],
        invitation: link ? { status: link, expires_at: "x" } : null,
      } as unknown as Workflow);
    expect(at()).toBe("none");
    expect(at(undefined, "APPROVED")).toBe("waiting");
    expect(at("COMPLETED", "ACCEPTED")).toBe("has-pass");
    expect(at("CANCELLED", "ACCEPTED")).toBe("said-no");
    expect(at("CANCELLED", "APPROVED")).toBe("waiting");
    expect(at(undefined, "EXPIRED")).toBe("link-ended");
    expect(at(undefined, "REJECTED")).toBe("none");
  });
});

test.each([
  ["READY_FOR_EXECUTION", "NOT_BOOKED", "ACTIVE", "form"],
  ["READY_FOR_EXECUTION", "NOT_BOOKED", "REVOKED", "stopped"],
  ["READY_FOR_EXECUTION", "NOT_BOOKED", "EXPIRED", "expired"],
  ["READY_FOR_EXECUTION", "ASKED", "ACTIVE", "booking"],
  ["EXECUTING", "NOT_BOOKED", "ACTIVE", "booking"],
] as const)(
  "a refused time: %s with the hospital saying %s, permission %s: %s",
  (state, status, permission, screen) => {
    expect(
      visitScreen({
        op: op(state),
        grant: grant(permission),
        visit: { ...visit, status },
      }),
    ).toBe(screen);
  },
);

test.each(["REVOKED", "CANCELLED", "REJECTED"])(
  "a permission that is %s: nothing is left to wait for",
  (status) => {
    const ready = {
      op: op("READY_FOR_EXECUTION"),
      grant: grant(status),
    };
    expect(visitScreen({ ...ready, visit })).toBe("stopped");
    expect(visitScreen({ ...ready, visit: null })).toBe("stopped");
    expect(passScreen(ready)).toBe("said-no");
    // Already with the hospital: it may still be booked.
    const sent = { op: op("EXECUTING"), grant: grant(status) };
    expect(visitScreen({ ...sent, visit })).toBe("booking");
    expect(passScreen(sent)).toBe("booking");
  },
);

// The branch stays EXECUTING when the service gives no answer.
test("an unanswered booking is not shown as one that is running", () => {
  const sent = { op: op("EXECUTING"), grant: grant("ACTIVE") };
  expect(visitScreen({ ...sent, visit, unanswered: true })).toBe("unsure");
  expect(passScreen({ ...sent, unanswered: true })).toBe("unsure");
  // The word counts only while the branch is at the service.
  const done = { op: op("COMPLETED"), grant: grant("ACTIVE") };
  expect(visitScreen({ ...done, visit, unanswered: true })).toBe("booked");
  expect(passScreen({ ...done, unanswered: true })).toBe("pass");
});

// Owner and invited person read one server: every difference is named here.
const GUEST_WORD: Record<string, string> = {
  booked: "pass",
  stopped: "said-no",
  expired: "link-ended",
  failed: "not-accepted", // no desk ticket for the invited person
  who: "share",
  unsure: "unsure",
  booking: "booking",
  confirm: "confirm",
  working: "working",
  permission: "permission",
};

test.each([
  "DRAFT",
  "ACTIVE",
  "AWAITING_CONSENT",
  "AWAITING_VERIFICATION",
  "AWAITING_OPERATION_APPROVAL",
  "READY_FOR_EXECUTION",
  "EXECUTING",
  "COMPLETED",
  "EXPIRED",
  "CANCELLED",
  "FAILED",
])("%s reads the same for the owner and the invited person", (state) => {
  for (const status of [
    undefined,
    "PROPOSED",
    "ACTIVE",
    "EXPIRED",
    "REVOKED",
    "CANCELLED",
    "REJECTED",
  ]) {
    const given = { op: op(state), grant: status ? grant(status) : undefined };
    // The owner's form is already sent: the invited person has none.
    const owner = visitScreen({ ...given, visit });
    expect([status, passScreen(given)]).toEqual([status, GUEST_WORD[owner]]);
  }
});

test("a new link is offered only when the server would take it", () => {
  const now = Date.parse("2030-01-01T10:00:00Z");
  const may = (pass?: string, booking = "COMPLETED", end = "2030-01-02") =>
    canInvite(
      {
        expires_at: `${end}T10:00:00Z`,
        operations: [
          op(booking),
          ...(pass ? [op(pass, "issue_attendant_pass")] : []),
        ],
      } as Workflow,
      now,
    );
  expect(may()).toBe(true);
  expect(may("CANCELLED")).toBe(true);
  for (const state of ["ACTIVE", "COMPLETED", "FAILED", "EXPIRED"])
    expect(may(state)).toBe(false);
  expect(may(undefined, "CANCELLED")).toBe(false);
  expect(may(undefined, "COMPLETED", "2029-12-31")).toBe(false);
});

test("a failed check is the desk's only with a desk ticket", () => {
  const failed = {
    op: { state: "FAILED" },
    visit: null,
    deskTicket: "4B7E",
  } as unknown as Parameters<typeof visitScreen>[0];
  expect(visitScreen(failed)).toBe("desk-no");
  expect(visitScreen({ ...failed, deskTicket: null })).toBe("failed");
});
