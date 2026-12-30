// The gateway routes the citizen's screens call.
import { list, text } from "@/live/http";

import type { Trace } from "@/developer/model";

import type { Session } from "./session";

export interface Operation {
  operation_ref: string;
  service_id: string;
  operation: string;
  state: string;
}
export interface Workflow {
  workflow_id: string;
  /** Only the owner is told it. */
  subject_ref?: string;
  state: string;
  created_at: string;
  expires_at: string;
  operations: Operation[];
  desk_ticket?: string | null;
  /** While the last question waits: when the server stops taking a yes. */
  answer_by?: string | null;
  invitation?: { status: string; expires_at: string } | null;
}
export interface Grant {
  grant_id: string;
  grant_type?: string;
  workflow_id: string;
  /** The branch it is for: a workflow can have an ended one and a new one. */
  operation_ref: string | null;
  service_id: string;
  operation: string;
  purpose: string;
  max_executions: number;
  status: string;
  issued_at: string;
  expires_at: string;
}
export interface Booking {
  workflow_id: string;
  operation: string;
  /** The execution's own state: UNKNOWN when the service gave no answer. */
  state: string;
  created_at: string;
  pass_code?: string | null;
  /** Set once the visit is cancelled; then there is no pass code. */
  cancelled_at?: string | null;
}
export interface Activity {
  event_type: string;
  occurred_at: string;
  workflow_id: string | null;
  service_id: string | null;
  claim_categories: string[];
  /** Done by "See what gets stopped". True only for the owner. */
  demonstration?: boolean;
}
export interface Invitation {
  invitation_id: string;
  workflow_id: string;
  role: "INVITER" | "INVITEE";
  status: string;
  issued_at: string;
  expires_at: string;
}

export const BOOK = "book_appointment";
export const PASS = "issue_attendant_pass";

export function gatewayClient(session: Session) {
  const api = "/api/v1/citizen";
  const items = async <T>(path: string) =>
    list(await session.gateway(`${api}${path}`), "items") as T[];
  const post = (path: string, body: object = {}, expect = 200) =>
    session.gateway(`${api}${path}`, body, expect);
  return {
    workflows: () => items<Workflow>("/workflows?limit=20"),
    workflow: async (id: string) => {
      const found = await session.gateway(`${api}/workflows/${id}`);
      list(found, "operations");
      return found as unknown as Workflow;
    },
    grants: () => items<Grant>("/delegations?limit=50"),
    bookings: () => items<Booking>("/bookings?limit=50"),
    activity: () => items<Activity>("/activity?limit=50"),
    /** One page, newest first, with the cursor of the older one. */
    activityPage: async (cursor?: string) => {
      const page = await session.gateway(
        `${api}/activity?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      return {
        items: list(page, "items") as Activity[],
        next: page.next_cursor as string | null | undefined,
      };
    },
    invitations: () => items<Invitation>("/invitations?limit=50"),
    /** The owner's record of one workflow (docs/app-contract.md, "Trace"). */
    trace: async (id: string) => {
      const found = await session.gateway(
        `${api}/workflows/${encodeURIComponent(id)}/trace`,
      );
      for (const key of ["calls", "audit", "receipts"]) list(found, key);
      return found as unknown as Trace;
    },
    grant: async (id: string) =>
      (await session.gateway(`${api}/delegations/${id}`)) as unknown as Grant,
    approveGrant: (id: string) => post(`/delegations/${id}/approve`),
    revokeGrant: (id: string) => post(`/delegations/${id}/revoke`),
    cancel: (workflow: string) => post(`/workflows/${workflow}/cancel`),
    /** Safe to send again: it finishes what an earlier call left. */
    cancelVisit: (workflow: string) =>
      post(`/workflows/${workflow}/visit/cancel`),
    approveOperation: (ref: string) => post(`/operations/${ref}/approve`),
    declineOperation: (ref: string) => post(`/operations/${ref}/decline`),
    chooseDesk: (consent: string) =>
      post(`/consents/${consent}/method`, {
        method: "assisted_manual_registration",
      }),
    runTicket: async (purpose: string, workflow?: string) =>
      text(
        await post(
          "/run-tickets",
          { purpose, ...(workflow ? { workflow_id: workflow } : {}) },
          201,
        ),
        "ticket",
      ),
    inputToken: async (
      workflow: string,
      operation: string,
      mode: "write" | "read",
    ) =>
      text(
        await post(`/workflows/${workflow}/intent-input`, { operation, mode }),
        "input_token",
      ),
    invite: async (workflow: string) => {
      const made = await post(
        `/workflows/${workflow}/invitations`,
        { service_id: "demo-attendant", operation: PASS },
        201,
      );
      return {
        token: text(made, "token"),
        expiresAt: text(made, "expires_at"),
      };
    },
    stopInvitation: (id: string) =>
      post(`/invitations/${id}/decision`, { decision: "REJECTED" }),
    accept: async (token: string) =>
      text(await post("/invitations/accept", { token }), "workflow_id"),
  };
}
