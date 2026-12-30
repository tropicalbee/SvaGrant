// Which screen a booking is on. Only what the server says goes in, so that a
// reload, a second tab and "Go to my visits" all land on the same question.
import type { Grant, Operation, Workflow } from "@/api/gateway";
import type { Visit } from "@/api/hospital";

export type VisitScreen =
  | "permission"
  | "form"
  | "who"
  | "confirm"
  | "ticket"
  | "desk-yes"
  | "desk-no"
  | "working"
  | "booking"
  | "booked"
  | "unsure"
  | "expired"
  | "stopped"
  | "failed"
  | "cancelled"
  | "cancel-unfinished";

export type PassScreen =
  | "permission"
  | "share"
  | "confirm"
  | "working"
  | "booking"
  | "pass"
  | "unsure"
  | "said-no"
  | "not-accepted"
  | "link-ended"
  | "pass-ended"
  | "no-pass";

const REFUSED = ["REVOKED", "CANCELLED", "REJECTED"];

export function visitScreen({
  op,
  grant,
  visit,
  deskTicket,
  unanswered,
}: {
  op: Operation;
  grant?: Grant;
  visit: Visit | null;
  deskTicket?: string | null;
  /** The service has not said whether it did it: the booking list knows. */
  unanswered?: boolean;
}): VisitScreen {
  switch (op.state) {
    case "COMPLETED":
      // The hospital has freed the time, and the gateway has not said so yet.
      return visit?.status === "CANCELLED" ? "cancel-unfinished" : "booked";
    case "EXECUTING":
      return unanswered ? "unsure" : "booking";
    case "READY_FOR_EXECUTION":
      // The gateway books nothing without the permission.
      if (grant && REFUSED.includes(grant.status)) return "stopped";
      // The hospital refused the time: it is the person's turn again.
      if (visit?.status !== "NOT_BOOKED") return "booking";
      return grant?.status === "EXPIRED" ? "expired" : "form";
    case "EXPIRED":
      return "expired";
    case "CANCELLED":
      return visit?.status === "CANCELLED" ? "cancelled" : "stopped";
    case "FAILED":
      // Only a refused check of the ID fails a branch (citizen_branch).
      return deskTicket ? "desk-no" : "failed";
  }
  if (grant && REFUSED.includes(grant.status)) return "stopped";
  if (op.state === "AWAITING_OPERATION_APPROVAL")
    return deskTicket ? "desk-yes" : "confirm";
  if (op.state === "AWAITING_VERIFICATION")
    return deskTicket ? "ticket" : "working";
  if (!grant) return "working";
  if (grant.status === "PROPOSED") return "permission";
  if (grant.status === "EXPIRED") return "expired";
  // The form comes first, even when the consent request is already waiting.
  if (!visit) return "form";
  return op.state === "AWAITING_CONSENT" ? "who" : "working";
}

export function passScreen({
  op,
  grant,
  unanswered,
}: {
  op: Operation;
  grant?: Grant;
  unanswered?: boolean;
}): PassScreen {
  switch (op.state) {
    case "COMPLETED":
      return "pass";
    case "EXECUTING":
      return unanswered ? "unsure" : "booking";
    case "READY_FOR_EXECUTION":
      return grant && REFUSED.includes(grant.status) ? "said-no" : "booking";
    case "EXPIRED":
      return "link-ended";
    case "CANCELLED":
      return "said-no";
    case "FAILED":
      return "not-accepted";
  }
  // The same order as visitScreen: a taken-back permission ends the questions.
  if (grant && REFUSED.includes(grant.status)) return "said-no";
  if (op.state === "AWAITING_OPERATION_APPROVAL") return "confirm";
  if (op.state === "AWAITING_VERIFICATION") return "working";
  if (!grant) return "working";
  if (grant.status === "EXPIRED") return "link-ended";
  if (grant.status === "PROPOSED") return "permission";
  return op.state === "AWAITING_CONSENT" ? "share" : "working";
}

/**
 * By when a question has to be answered. The server's own time for the last
 * one, else the permission's end, which comes long before the visit's day.
 */
export const answerBy = ({
  workflow,
  grant,
}: {
  workflow: Workflow;
  grant?: Grant;
}) => workflow.answer_by ?? grant?.expires_at ?? workflow.expires_at;

export const asks = (screen: VisitScreen) =>
  ["permission", "form", "who", "confirm", "desk-yes"].includes(screen);

/** Nothing is left to ask or to stop on the owner's visit. */
export const ended = (screen: VisitScreen) =>
  [
    "booked",
    "stopped",
    "expired",
    "failed",
    "desk-no",
    "cancelled",
    "cancel-unfinished",
  ].includes(screen);

/** Sent to the service: it can no longer be stopped. */
export const atService = (screen: VisitScreen) =>
  screen === "booking" || screen === "unsure";

export type Companion =
  "none" | "waiting" | "has-pass" | "said-no" | "no-pass" | "link-ended";

/**
 * The gateway takes a new link only after the booking, and while no pass is
 * made or being made. A pass that failed or ran out still counts.
 */
export const canInvite = (workflow: Workflow, now: number) =>
  Date.parse(workflow.expires_at) > now &&
  workflow.operations.some(
    (item) =>
      item.operation === "book_appointment" && item.state === "COMPLETED",
  ) &&
  !workflow.operations.some(
    (item) =>
      item.operation === "issue_attendant_pass" && item.state !== "CANCELLED",
  );

/** What the owner is told about the person coming along. */
export function companion(workflow: Workflow): Companion {
  const op = workflow.operations.find(
    (item) => item.operation === "issue_attendant_pass",
  );
  const link = workflow.invitation;
  // A newer link than a finished branch is a new question.
  if (link?.status === "APPROVED") return "waiting";
  if (op?.state === "COMPLETED") return "has-pass";
  if (op?.state === "CANCELLED") return "said-no";
  if (op?.state === "FAILED") return "no-pass";
  if (op?.state === "EXPIRED" || link?.status === "EXPIRED")
    return "link-ended";
  return link?.status === "ACCEPTED" || op ? "waiting" : "none";
}

/** The newest permission to work on this branch, never a booking approval. */
export function delegation(
  grants: Grant[],
  workflow: string,
  operation: string,
) {
  return grants
    .filter(
      (grant) =>
        grant.workflow_id === workflow &&
        grant.operation === operation &&
        grant.grant_type !== "OPERATION_AUTHORIZATION",
    )
    .sort((a, b) => Date.parse(b.issued_at) - Date.parse(a.issued_at))[0];
}
