// The answers of the services, for one visit of Meera's in the scripted demo.
// It is a `fetch` that never calls the network. Nothing is kept that a real
// service would not know: each state is worked out from what happened and when.
import { BOOK, type Activity, type Grant } from "@/api/gateway";

// The hospital's own free times and departments.
import {
  departments,
  upcomingSlots,
} from "../../../../services/hospital/src/visits";

const KEY = "svagrant-scripted";
const PASSWORD = "maple-river-42";
// How long the AI agent takes for a step.
const STEP = 1500;
const MINUTE = 60_000;
const PERMISSION = 15 * MINUTE;

interface Visit {
  id: string;
  createdAt: number;
  grant?: "PROPOSED" | "ACTIVE" | "CONSUMED" | "REVOKED" | "CANCELLED";
  askedAt: number;
  form?: { department: string; slot: string; reason: string; at: number };
  consent?: "PENDING" | "APPROVED" | "REJECTED";
  sharedAt?: number;
  confirmedAt?: number;
  bookedAt?: number;
  cancelledAt?: number;
}

interface State {
  visits: Visit[];
  events: Activity[];
  token?: string;
  csrf?: string;
  reauthAt: number;
  /** The visit the next run works on; "new" makes one. */
  ticket?: string;
  /** She chose the hospital desk, which only the real services have. */
  desk?: string;
}

const fresh = (): State => ({ visits: [], events: [], reauthAt: 0 });

const iso = (at: number) => new Date(at).toISOString();

const grantEnd = (visit: Visit) => visit.askedAt + PERMISSION;

function grantStatus(visit: Visit, now: number) {
  const open = visit.grant === "PROPOSED" || visit.grant === "ACTIVE";
  return open && now >= grantEnd(visit) ? "EXPIRED" : visit.grant;
}

function branch(visit: Visit, now: number) {
  if (visit.cancelledAt) return "CANCELLED";
  if (visit.bookedAt) return "COMPLETED";
  if (grantStatus(visit, now) === "EXPIRED") return "EXPIRED";
  if (visit.confirmedAt) return "READY_FOR_EXECUTION";
  if (visit.sharedAt) return "AWAITING_OPERATION_APPROVAL";
  if (visit.consent === "APPROVED") return "AWAITING_VERIFICATION";
  return visit.consent ? "AWAITING_CONSENT" : "DRAFT";
}

const open = (visit: Visit, now: number) =>
  !["CANCELLED", "COMPLETED", "EXPIRED"].includes(branch(visit, now));

function record(
  state: State,
  visit: Visit,
  at: number,
  type: string,
  claims: string[] = [],
) {
  state.events.push({
    event_type: type,
    occurred_at: iso(at),
    workflow_id: visit.id,
    service_id: "demo-hospital",
    claim_categories: claims,
  });
}

const claims = ["full_name", "date_of_birth"];

// The AI agent's steps that are due by now.
function advance(state: State, now: number) {
  for (const visit of state.visits) {
    if (visit.cancelledAt) continue;
    const asks = visit.createdAt + STEP;
    if (!visit.grant && now >= asks) {
      visit.grant = "PROPOSED";
      visit.askedAt = asks;
      record(state, visit, asks, "DELEGATION_REQUESTED");
    }
    if (visit.grant !== "ACTIVE") continue;
    if (visit.form && !visit.consent) {
      const at = visit.form.at + STEP;
      if (now >= at && at < grantEnd(visit)) {
        visit.consent = "PENDING";
        record(state, visit, at, "CONSENT_REQUESTED", claims);
      }
    }
    if (visit.confirmedAt) {
      const at = visit.confirmedAt + STEP;
      if (now >= at && at < grantEnd(visit)) {
        visit.bookedAt = at;
        visit.grant = "CONSUMED";
        record(state, visit, at, "GRANT_CONSUMED");
      }
    }
  }
}

const reply = (status: number, body?: object) =>
  new Response(body ? JSON.stringify(body) : null, {
    status,
    headers: { "content-type": "application/json" },
  });
const refuse = (status: number, code: string) =>
  reply(status, { error: { code } });
// The wallet's sign-in routes answer with the code alone.
const deny = (code: string) => reply(401, { error: code });
const missing = () => refuse(404, "NOT_FOUND");
const conflict = () => refuse(409, "CONFLICT");
const items = (list: object[]) =>
  reply(200, { items: list, next_cursor: null });

function workflowView(visit: Visit, now: number) {
  const state = branch(visit, now);
  return {
    workflow_id: visit.id,
    subject_ref: "meera",
    state: ["COMPLETED", "CANCELLED", "EXPIRED"].includes(state)
      ? state
      : "ACTIVE",
    created_at: iso(visit.createdAt),
    expires_at: iso(visit.createdAt + 24 * 60 * MINUTE),
    operations: [
      {
        operation_ref: `op-${visit.id}`,
        service_id: "demo-hospital",
        operation: BOOK,
        state,
      },
    ],
    desk_ticket: null,
    invitation: null,
    ...(state === "AWAITING_OPERATION_APPROVAL"
      ? { answer_by: iso(grantEnd(visit)) }
      : {}),
  };
}

const grantView = (visit: Visit, now: number): Grant => ({
  grant_id: `grant-${visit.id}`,
  grant_type: "WORKFLOW_DELEGATION",
  workflow_id: visit.id,
  operation_ref: `op-${visit.id}`,
  service_id: "demo-hospital",
  operation: BOOK,
  purpose: "patient_registration",
  max_executions: 1,
  status: grantStatus(visit, now)!,
  issued_at: iso(visit.askedAt),
  expires_at: iso(grantEnd(visit)),
});

const consentView = (visit: Visit) => ({
  request_id: `consent-${visit.id}`,
  workflow_id: visit.id,
  service_id: "demo-hospital",
  purpose: "patient_registration",
  requested_claims: claims,
  policy_version: "1",
  verifier_challenge_ref: `challenge-${visit.id}`,
  audience: "demo-hospital",
  status: visit.consent!,
  expires_at: iso(grantEnd(visit)),
});

// What a wallet gets after her yes, and again when that answer was lost.
const approval = (visit: Visit) => ({
  status: "APPROVED",
  nonce: `nonce-${visit.id}`,
  challenge_ref: `challenge-${visit.id}`,
  audience: "demo-hospital",
});

export function createServer({
  storage,
  now,
  desk,
}: {
  storage: Pick<Storage, "getItem" | "setItem">;
  now: () => number;
  /** She chose the hospital desk: the page says that it needs real services. */
  desk?: (workflow: string) => void;
}): typeof fetch {
  function load(): State {
    try {
      const found = JSON.parse(storage.getItem(KEY) ?? "null") as State | null;
      if (Array.isArray(found?.visits) && Array.isArray(found.events))
        return found;
    } catch {
      // Broken content is a fresh start, as missing content is.
    }
    return fresh();
  }

  function answer(
    state: State,
    method: string,
    url: URL,
    headers: Headers,
    body: Record<string, unknown>,
  ): Response {
    const at = now();
    // A visit's own references all end in its id.
    const named = /(?:(?:op|grant|consent|run)-)?(visit-\d+)/.exec(
      url.pathname,
    );
    const path = named
      ? url.pathname.replace(named[0], ":id")
      : url.pathname.replace(/\/$/, "");
    const route = `${method} ${path}`;
    const visit = state.visits.find((item) => item.id === named?.[1]);
    if (named && !visit) return missing();
    const bearer = headers.get("authorization")?.replace("Bearer ", "");
    const freshPassword = () => at - state.reauthAt <= 5 * MINUTE;
    const stale = () => refuse(403, "REAUTH_REQUIRED");

    switch (route) {
      case "POST /svc/wallet/v1/guests":
        Object.assign(state, fresh());
        return reply(201, {
          expires_at: iso(at + 24 * 60 * MINUTE),
          people: [
            { persona: "meera", profile_id: "meera", password: PASSWORD },
          ],
        });
      case "POST /svc/wallet/v1/sessions":
        if (body.profileId !== "meera" || body.password !== PASSWORD)
          return deny("AUTHENTICATION_FAILED");
        state.token = crypto.randomUUID();
        state.reauthAt = 0;
        return reply(201, {
          token: state.token,
          expiresAt: iso(at + 60 * MINUTE),
        });
      case "GET /svc/issuer/.well-known/jwks.json":
        return reply(200, { keys: [{ kid: "scripted" }] });
      case "POST /svc/gateway/api/v1/citizen-sessions":
        if (body.assertion !== state.token || !state.token) break;
        state.csrf = crypto.randomUUID();
        return reply(201, { csrf_token: state.csrf });
    }

    if (path.startsWith("/svc/wallet/")) {
      if (!state.token || bearer !== state.token)
        return deny("SESSION_INVALID");
      switch (route) {
        case "POST /svc/wallet/v1/sessions/reauth":
          if (body.password !== PASSWORD) return deny("AUTHENTICATION_FAILED");
          state.reauthAt = at;
          return reply(204);
        case "DELETE /svc/wallet/v1/sessions/current":
          state.token = undefined;
          return reply(204);
        case "POST /svc/wallet/v1/gateway-assertions":
          return reply(200, { assertion: state.token });
        case "POST /svc/wallet/v1/credential-offers":
          return reply(201, {
            pre_authorized_code: "scripted",
            expires_in: 300,
          });
        case "GET /svc/wallet/v1/consents/pending":
          return items(
            state.visits
              .filter(
                (item) =>
                  open(item, at) &&
                  item.grant === "ACTIVE" &&
                  !item.sharedAt &&
                  (item.consent === "PENDING" || item.consent === "APPROVED"),
              )
              .map(consentView),
          );
        case "POST /svc/wallet/v1/consents/:id/decision":
          if (!visit!.consent) return missing();
          if (body.decision === "APPROVED" && !freshPassword()) return stale();
          if (visit!.consent !== "PENDING" || !open(visit!, at))
            return conflict();
          if (body.decision === "REJECTED") {
            visit!.consent = "REJECTED";
            record(state, visit!, at, "CONSENT_REJECTED", claims);
            return reply(200, { status: "REJECTED" });
          }
          visit!.consent = "APPROVED";
          record(state, visit!, at, "CONSENT_APPROVED", claims);
          return reply(200, approval(visit!));
        case "POST /svc/wallet/v1/consents/:id/challenge":
          if (!freshPassword()) return stale();
          if (visit!.consent !== "APPROVED" || visit!.sharedAt)
            return conflict();
          return reply(200, approval(visit!));
      }
      return missing();
    }

    if (route === "POST /svc/hospital/verifications/presentations") {
      const shared = JSON.parse(
        (body.presentation as string | undefined) ?? "{}",
      ) as { nonce?: string; audience?: string };
      const found = state.visits.find(
        (item) => body.challenge_ref === `challenge-${item.id}`,
      );
      if (found?.sharedAt) return refuse(409, "NONCE_REPLAY");
      const good =
        found?.consent === "APPROVED" &&
        open(found, at) &&
        shared.nonce === `nonce-${found.id}` &&
        shared.audience === "demo-hospital";
      if (good) {
        found.sharedAt = at;
        record(state, found, at, "VERIFICATION_SUCCEEDED", claims);
      }
      return reply(200, { result: good ? "VERIFIED" : "REJECTED" });
    }

    if (path.startsWith("/svc/hospital/")) {
      const [, mode, id] =
        /^input:(read|write):(visit-\d+)$/.exec(bearer ?? "") ?? [];
      const mine = state.visits.find((item) => item.id === id);
      if (!mine) return refuse(401, "UNAUTHENTICATED");
      const slots = upcomingSlots(new Date(at));
      const form = mine.form;
      switch (route) {
        case "GET /svc/hospital/intents/slots":
          return reply(200, { slots, departments });
        case "GET /svc/hospital/intents/current":
          return form ? reply(200, form) : missing();
        case "GET /svc/hospital/visits/current":
          if (!form) return missing();
          return reply(200, {
            department: form.department,
            slot: form.slot,
            status: !mine.bookedAt
              ? "ASKED"
              : mine.cancelledAt
                ? "CANCELLED"
                : "BOOKED",
          });
        case "POST /svc/hospital/intents": {
          if (mode !== "write" || mine.confirmedAt || !open(mine, at))
            return conflict();
          const { department, slot, reason = "" } = body;
          if (
            !departments.some((item) => item.id === department) ||
            !slots.includes(slot as string) ||
            typeof reason !== "string"
          )
            return refuse(422, "VALIDATION_ERROR");
          mine.form = {
            department: department as string,
            slot: slot as string,
            reason,
            at,
          };
          return reply(200, mine.form);
        }
      }
      return missing();
    }

    if (path.startsWith("/svc/runner/")) {
      if (route === "POST /svc/runner/runs") {
        if (bearer !== "run-ticket" || !state.ticket)
          return refuse(401, "UNAUTHENTICATED");
        let id = state.ticket;
        if (id === "new") {
          id = `visit-${state.visits.length + 1}`;
          const made = { id, createdAt: at, askedAt: 0 };
          state.visits.push(made);
          record(state, made, at, "WORKFLOW_CREATED");
        }
        state.ticket = undefined;
        return reply(201, { run_id: `run-${id}`, run_token: `token-${id}` });
      }
      if (!visit || bearer !== `token-${visit.id}`)
        return refuse(401, "UNAUTHENTICATED");
      if (route === "GET /svc/runner/runs/:id")
        return reply(200, {
          events: [{ type: "WORKFLOW_CREATED", workflow_id: visit.id }].slice(
            Number(url.searchParams.get("after")),
          ),
          next: 1,
          status: open(visit, at) ? "running" : "completed",
        });
      if (route === "POST /svc/runner/runs/:id/stop")
        return reply(200, { status: "stopped" });
      return missing();
    }

    if (!path.startsWith("/svc/gateway/")) return missing();
    if (!state.csrf || headers.get("x-csrf-token") !== state.csrf)
      return refuse(401, "UNAUTHENTICATED");
    const newest = [...state.visits].reverse();
    const asked = newest.filter((item) => item.grant);
    switch (route.replace("/svc/gateway/api/v1", "")) {
      case "DELETE /citizen-sessions/current":
        state.csrf = undefined;
        return reply(204);
      case "GET /citizen/workflows":
        return items(newest.map((item) => workflowView(item, at)));
      case "GET /citizen/workflows/:id":
        if (state.desk === visit!.id) {
          state.desk = undefined;
          desk?.(visit!.id);
        }
        return reply(200, workflowView(visit!, at));
      case "GET /citizen/delegations":
        return items(asked.map((item) => grantView(item, at)));
      case "GET /citizen/delegations/:id":
        return visit!.grant ? reply(200, grantView(visit!, at)) : missing();
      case "POST /citizen/delegations/:id/approve":
        if (!freshPassword()) return stale();
        if (grantStatus(visit!, at) !== "PROPOSED") return conflict();
        visit!.grant = "ACTIVE";
        record(state, visit!, at, "DELEGATION_APPROVED");
        return reply(200, grantView(visit!, at));
      case "POST /citizen/delegations/:id/revoke":
        if (grantStatus(visit!, at) !== "ACTIVE") return conflict();
        visit!.grant = "REVOKED";
        record(state, visit!, at, "GRANT_REVOKED");
        return reply(200, grantView(visit!, at));
      case "POST /citizen/workflows/:id/intent-input": {
        const mode = body.mode === "read" ? "read" : "write";
        if (mode === "write" && !open(visit!, at)) return conflict();
        return reply(200, { input_token: `input:${mode}:${visit!.id}` });
      }
      case "POST /citizen/consents/:id/method":
        if (visit!.consent !== "PENDING") return conflict();
        state.desk = visit!.id;
        return reply(200, {});
      case "POST /citizen/operations/:id/approve":
        if (!freshPassword()) return stale();
        if (
          branch(visit!, at) !== "AWAITING_OPERATION_APPROVAL" ||
          visit!.grant !== "ACTIVE"
        )
          return conflict();
        visit!.confirmedAt = at;
        record(state, visit!, at, "OPERATION_AUTHORIZED");
        return reply(200, { status: "READY_FOR_EXECUTION" });
      case "POST /citizen/operations/:id/decline":
        if (branch(visit!, at) !== "AWAITING_OPERATION_APPROVAL")
          return conflict();
        visit!.cancelledAt = at;
        record(state, visit!, at, "OPERATION_DECLINED");
        return reply(200, { status: "CANCELLED" });
      case "POST /citizen/workflows/:id/cancel":
        if (!open(visit!, at)) return conflict();
        visit!.cancelledAt = at;
        if (visit!.grant === "ACTIVE") {
          visit!.grant = "REVOKED";
          record(state, visit!, at, "GRANT_REVOKED");
        } else if (visit!.grant !== "REVOKED") visit!.grant &&= "CANCELLED";
        record(state, visit!, at, "WORKFLOW_CANCELLED");
        return reply(200, workflowView(visit!, at));
      case "POST /citizen/workflows/:id/visit/cancel":
        if (!freshPassword()) return stale();
        if (!visit!.bookedAt || Date.parse(visit!.form!.slot) <= at)
          return conflict();
        if (!visit!.cancelledAt) {
          visit!.cancelledAt = at;
          record(state, visit!, at, "VISIT_CANCELLED");
        }
        return reply(200, workflowView(visit!, at));
      case "GET /citizen/bookings":
        return items(
          newest
            .filter((item) => item.bookedAt)
            .map((item) => ({
              workflow_id: item.id,
              operation: BOOK,
              state: "SUCCEEDED",
              created_at: iso(item.bookedAt!),
              pass_code: null,
              cancelled_at: item.cancelledAt ? iso(item.cancelledAt) : null,
            })),
        );
      case "GET /citizen/activity":
        return items(
          [...state.events]
            .reverse()
            .sort(
              (a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at),
            ),
        );
      case "GET /citizen/invitations":
        return items([]);
      case "POST /citizen/run-tickets": {
        const id = body.workflow_id;
        if (body.purpose !== BOOK) break;
        if (id && !state.visits.some((item) => item.id === id))
          return missing();
        state.ticket = typeof id === "string" ? id : "new";
        return reply(201, {
          ticket: "run-ticket",
          expires_at: iso(at + MINUTE),
        });
      }
    }
    return missing();
  }

  return (input, init) =>
    new Promise((done) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const state = load();
      advance(state, now());
      const response = answer(
        state,
        init?.method ?? "GET",
        url,
        new Headers(init?.headers),
        JSON.parse((init?.body as string | undefined) ?? "{}") as Record<
          string,
          unknown
        >,
      );
      storage.setItem(KEY, JSON.stringify(state));
      done(response);
    });
}
