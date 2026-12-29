import { describe, expect, test } from "vitest";

import type { Grant, Operation, Workflow } from "@/api/gateway";

import { companion, delegation, passScreen, visitScreen } from "./state";

const op = (state: string, operation = "book_appointment"): Operation => ({
  operation_ref: "r",
  service_id: "demo-hospital",
  operation,
  state,
});
const grant = (status: string, more: Partial<Grant> = {}): Grant => ({
  grant_id: "g",
  workflow_id: "w",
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
    // Never booked until the server says so.
    ["UNKNOWN", "ACTIVE", true, null, "unsure"],
    ["COMPLETED", "ACTIVE", true, null, "booked"],
    ["EXPIRED", "ACTIVE", true, null, "expired"],
    ["CANCELLED", "ACTIVE", true, null, "stopped"],
    ["ACTIVE", "REVOKED", false, null, "stopped"],
    ["FAILED", "ACTIVE", true, "4B7E", "desk-no"],
    ["FAILED", "ACTIVE", true, null, "failed"],
  ])("%s with permission %s, form sent %s, ticket %s: %s", (state, status, sent, ticket, screen) => {
    expect(
      visitScreen({
        op: op(state),
        grant: status ? grant(status) : undefined,
        visit: sent ? visit : null,
        deskTicket: ticket,
        refused: true,
      }),
    ).toBe(screen);
  });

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
      ],
      "w",
      "book_appointment",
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

test("the desk said no only when the server says the check was refused", () => {
  const failed = {
    op: { state: "FAILED" },
    visit: null,
    deskTicket: "4B7E",
  } as unknown as Parameters<typeof visitScreen>[0];
  expect(visitScreen(failed)).toBe("failed");
  expect(visitScreen({ ...failed, refused: true })).toBe("desk-no");
});
