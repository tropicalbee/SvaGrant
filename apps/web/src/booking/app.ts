// What the screens read and do, over the four service clients. Everything kept
// here is dropped when another person may be on screen.
import {
  BOOK,
  gatewayClient,
  PASS,
  type Booking as Execution,
  type Grant,
  type Workflow,
} from "@/api/gateway";
import { hospitalClient, type Visit } from "@/api/hospital";
import { runnerClient } from "@/api/runner";
import { requireMatch } from "@/api/checks";
import type { Session } from "@/api/session";
import { shown as pageShown } from "@/api/visible";
import { walletClient, type Consent } from "@/api/wallet";
import { codeOf, LiveError } from "@/live/http";

import { delegation, ended, passScreen, visitScreen } from "./state";

// Screens on which the next step is the AI agent's.
const AGENTS_TURN = ["working", "booking", "unsure"];
// How long before a run that ended, or never started, is asked about again.
const RUN_AGAIN_MS = 30_000;
const REFUSALS = [
  "OPERATION_DECLINED",
  "CONSENT_REJECTED",
  "DELEGATION_REJECTED",
];

export type KnownVisit = Visit & { name: string };

export function createBooking(
  session: Session,
  sleep = (ms: number) =>
    new Promise<unknown>((resolve) => setTimeout(resolve, ms)),
  shown: () => Promise<unknown> = pageShown,
) {
  const gateway = gatewayClient(session);
  const wallet = walletClient(session);
  const hospital = hospitalClient(session);
  const runner = runnerClient(session);

  let seen = session.epoch();
  const readTokens = new Map<string, string>();
  const finished = new Map<string, KnownVisit>();
  const looked = new Map<string, number>();
  const departments = new Map<string, string>();
  // Whether she said no, by cancelled branch: that no longer changes.
  const refusals = new Map<string, boolean>();
  // Workflows whose last booking read said that no answer came.
  const unanswered = new Set<string>();
  let run: { id: string; token: string; workflow?: string } | null = null;
  function kept() {
    if (seen === session.epoch()) return;
    seen = session.epoch();
    readTokens.clear();
    finished.clear();
    looked.clear();
    unanswered.clear();
    refusals.clear();
    run = null;
  }

  // A 429 is a wait, not a failure.
  async function patiently<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await shown();
      try {
        return await work();
      } catch (error) {
        if (codeOf(error) !== "RATE_LIMITED" || attempt === 3) throw error;
        await sleep(((error as LiveError).retryAfter ?? 30) * 1000);
      }
    }
  }

  // The department names are the hospital's: they come with its free times.
  async function named(visit: Visit, token: string): Promise<KnownVisit> {
    if (!departments.has(visit.department))
      for (const item of (await hospital.slots(token)).departments)
        departments.set(item.id, item.name);
    return {
      ...visit,
      name: departments.get(visit.department) ?? visit.department,
    };
  }

  async function facts(workflow: string): Promise<KnownVisit | null> {
    kept();
    const known = finished.get(workflow);
    if (known) return known;
    const read = async () => {
      let token = readTokens.get(workflow);
      if (!token) {
        token = await gateway.inputToken(workflow, BOOK, "read");
        readTokens.set(workflow, token);
      }
      const found = await hospital.visit(token);
      return found && named(found, token);
    };
    let visit: KnownVisit | null;
    try {
      visit = await read();
    } catch (error) {
      if (codeOf(error) === "SWITCHED") throw error;
      // The token may have run out: one fresh one.
      readTokens.delete(workflow);
      visit = await read();
    }
    // NOT_BOOKED is not the end: a newer form replaces it.
    if (visit?.status === "BOOKED") finished.set(workflow, visit);
    return visit;
  }

  // The booking list, read at most once for a round of visits.
  function bookingList() {
    let list: Promise<Execution[]> | undefined;
    return () => (list ??= gateway.bookings());
  }

  // The branch reads EXECUTING whether the service is working or never
  // answered. Only the newest booking of it tells the two apart.
  async function noAnswer(
    workflow: string,
    operation: string,
    bookings: () => Promise<Execution[]>,
  ) {
    kept();
    try {
      const [newest] = (await bookings())
        .filter(
          (item) =>
            item.workflow_id === workflow && item.operation === operation,
        )
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      if (newest?.state === "UNKNOWN") unanswered.add(workflow);
      else unanswered.delete(workflow);
    } catch (error) {
      // What was known before still stands.
      if (codeOf(error) === "SWITCHED") throw error;
    }
    return unanswered.has(workflow);
  }

  // Her no can be older than the first page of her activity. Newest first, it
  // counts only if it came after she last accepted a link.
  async function saidNo(workflow: string, branch: string) {
    const known = refusals.get(branch);
    if (known !== undefined) return known;
    let found: string | undefined;
    let cursor: string | null | undefined;
    do {
      const page = await gateway.activityPage(cursor ?? undefined);
      found = page.items.find(
        (item) =>
          item.workflow_id === workflow &&
          [...REFUSALS, "INVITATION_ACCEPTED"].includes(item.event_type),
      )?.event_type;
      cursor = page.next;
    } while (!found && cursor);
    const said = REFUSALS.includes(found ?? "");
    refusals.set(branch, said);
    return said;
  }

  async function read(
    workflow: Workflow,
    grants: Grant[],
    bookings = bookingList(),
  ) {
    const owner = workflow.subject_ref !== undefined;
    const operation = owner ? BOOK : PASS;
    const op = workflow.operations.find((o) => o.operation === operation);
    if (!op) return null;
    const grant = delegation(grants, op.operation_ref);
    const waiting =
      op.state === "EXECUTING" &&
      (await noAnswer(workflow.workflow_id, operation, bookings));
    if (!owner) {
      let screen = passScreen({ op, grant, unanswered: waiting });
      const hers = async () =>
        (await bookings()).find(
          (item) =>
            item.workflow_id === workflow.workflow_id &&
            item.operation === PASS &&
            item.state === "SUCCEEDED",
        );
      // Cancelled with a pass made, or without her own no: the visit is gone.
      if (op.state === "CANCELLED") {
        if (await hers()) screen = "pass-ended";
        else if (!(await saidNo(workflow.workflow_id, op.operation_ref)))
          screen = "no-pass";
      }
      const made = screen === "pass" ? await hers() : undefined;
      return {
        owner: false as const,
        workflow,
        op,
        grant,
        screen,
        passCode: made?.pass_code,
        // Never later than the pass itself.
        passAt: made?.created_at,
      };
    }
    // Cancelled meanwhile: the booked visit kept here is out of date.
    if (op.state === "CANCELLED") finished.delete(workflow.workflow_id);
    // Before the permission there is nothing at the hospital to read.
    const visit =
      grant && grant.status !== "PROPOSED"
        ? await facts(workflow.workflow_id)
        : null;
    const screen = visitScreen({
      op,
      grant,
      visit,
      deskTicket: workflow.desk_ticket,
      unanswered: waiting,
    });
    return { owner: true as const, workflow, op, grant, visit, screen };
  }

  async function consentFor(workflow: string): Promise<Consent | undefined> {
    return (await wallet.pending()).find(
      (item) => item.workflow_id === workflow,
    );
  }

  // Only the gateway's list tells whether approved details have arrived.
  type Found = NonNullable<Awaited<ReturnType<typeof read>>>;
  const mayBeUnsent = (found: Found) =>
    found.screen === "working" && found.op.state === "AWAITING_VERIFICATION";

  // Approved and not arrived: the person is asked again, not left waiting.
  function askAgain(found: Found, consent?: Consent) {
    if (mayBeUnsent(found) && consent?.status === "APPROVED")
      found.screen = found.owner ? "who" : "share";
  }

  async function visit(id: string) {
    const workflow = await gateway.workflow(id);
    const grants = await gateway.grants();
    const found = await read(workflow, grants);
    if (!found) throw new LiveError("NOT_FOUND");
    const sent = mayBeUnsent(found);
    let consent =
      sent || found.screen === "who" || found.screen === "share"
        ? await consentFor(id)
        : undefined;
    if (sent) {
      askAgain(found, consent);
      if (found.screen === "working") consent = undefined;
    }
    // Not awaited: the screen shows while the run is asked for.
    if (AGENTS_TURN.includes(found.screen))
      void ensureRun(found).catch(() => {});
    const stopped = consent ? await wallet.sharingStopped() : false;
    // A new visit is offered only when no other one is open.
    const another = found.screen === "expired" && (await otherOpen(id, grants));
    return { ...found, consent, stopped, another };
  }

  async function otherOpen(id: string, grants: Grant[]) {
    return (await gateway.workflows()).some((workflow) => {
      if (workflow.subject_ref === undefined || workflow.workflow_id === id)
        return false;
      const op = workflow.operations.find((o) => o.operation === BOOK);
      if (!op) return false;
      const grant = delegation(grants, op.operation_ref);
      const deskTicket = workflow.desk_ticket;
      return !ended(visitScreen({ op, grant, visit: null, deskTicket }));
    });
  }

  async function home() {
    const workflows = await gateway.workflows();
    const grants = await gateway.grants();
    const visits: NonNullable<Awaited<ReturnType<typeof read>>>[] = [];
    // One after the other: the hospital and gateway limit each address.
    const bookings = bookingList();
    for (const workflow of workflows) {
      const found = await read(workflow, grants, bookings);
      if (found) visits.push(found);
    }
    const waiting = visits.some(
      (item) => (item.owner && item.screen === "who") || mayBeUnsent(item),
    )
      ? await wallet.pending()
      : [];
    for (const item of visits)
      askAgain(
        item,
        waiting.find(
          (consent) => consent.workflow_id === item.workflow.workflow_id,
        ),
      );
    const active = grants.find(
      (grant) =>
        grant.grant_type !== "OPERATION_AUTHORIZATION" &&
        grant.status === "ACTIVE" &&
        visits.some(
          (item) =>
            item.op.operation_ref === grant.operation_ref &&
            !["COMPLETED", "CANCELLED", "EXPIRED", "FAILED"].includes(
              item.op.state,
            ),
        ),
    );
    return { visits, waiting, active };
  }

  async function start(purpose: string, workflow?: string) {
    return patiently(async () =>
      runner.start(await gateway.runTicket(purpose, workflow)),
    );
  }

  // A run can end before the visit is finished, above all while the person is
  // at the hospital desk. It goes on with the same visit, never a new one.
  async function ensureRun(found: {
    owner: boolean;
    screen: string;
    workflow: Workflow;
    op: { operation_ref: string };
  }): Promise<void> {
    kept();
    const workflow = found.workflow.workflow_id;
    // A new step asks at once, and so does a new branch.
    const step = `${found.op.operation_ref} ${found.screen}`;
    const last = looked.get(step);
    if (last !== undefined && session.now() - last < RUN_AGAIN_MS) return;
    looked.set(step, session.now());
    try {
      if (run?.workflow === workflow) {
        const page = await runner.events(run, 0).catch(() => undefined);
        if (page?.status === "running") return;
      }
      run = {
        ...(await start(found.owner ? BOOK : PASS, workflow)),
        workflow,
      };
    } catch (error) {
      // A run is going, or none can start now: the screen waits either way.
      if (codeOf(error) === "SWITCHED") throw error;
    }
  }

  // Waits for the run to say which visit it made.
  async function workflowOf(started: { id: string; token: string }) {
    let after = 0;
    for (let attempt = 0; attempt < 40; attempt++) {
      const page = await patiently(() => runner.events(started, after));
      const made = page.events.find((event) => event.workflow_id);
      if (made?.workflow_id) return made.workflow_id;
      if (page.status !== "running") break;
      after = page.next;
      await sleep(1500);
    }
    throw new LiveError("AGENT_FAILED");
  }

  async function book(): Promise<string> {
    kept();
    try {
      const started = await start(BOOK);
      run = started;
      const workflow = await workflowOf(started);
      run = { ...started, workflow };
      return workflow;
    } catch (error) {
      if (codeOf(error) !== "RUN_ACTIVE") throw error;
      // A run is going already: take the person to its visit.
      const open = (await gateway.workflows()).find(
        (item) =>
          item.subject_ref !== undefined &&
          ![
            "COMPLETED",
            "PARTIALLY_COMPLETED",
            "CANCELLED",
            "EXPIRED",
            "FAILED",
          ].includes(item.state),
      );
      if (!open) throw error;
      return open.workflow_id;
    }
  }

  async function stopVisit(workflow: string) {
    await gateway.cancel(workflow);
    if (run?.workflow === workflow)
      await runner.stop(run).catch(() => undefined);
  }

  // No to a request: nothing is sent, and what needed it ends. Gives back
  // whether an earlier try may have gone out.
  async function refuse(consent: Consent) {
    const early = await wallet.refuse(consent.request_id);
    const hospital = consent.service_id === "demo-hospital";
    const open = async () =>
      (await gateway.workflow(consent.workflow_id)).operations.find(
        (item) =>
          item.operation === (hospital ? BOOK : PASS) &&
          !["CANCELLED", "EXPIRED", "FAILED"].includes(item.state),
      );
    try {
      if (hospital) await stopVisit(consent.workflow_id);
      else {
        const op = await open();
        if (op) await gateway.declineOperation(op.operation_ref);
      }
    } catch (error) {
      // Refused as already ended is no failure, unless something is open.
      if (codeOf(error) !== "CONFLICT" || (await open())) throw error;
    }
    return early || consent.status === "APPROVED";
  }

  async function cancelVisit(workflow: string) {
    try {
      await gateway.cancelVisit(workflow);
    } finally {
      // Also after a failure: part of it may be done.
      finished.delete(workflow);
    }
  }

  async function allow(grantId: string, workflow: string, operation: string) {
    const grant = await gateway.grant(grantId);
    requireMatch(grant, {
      status: "PROPOSED",
      workflow_id: workflow,
      service_id: operation === BOOK ? "demo-hospital" : "demo-attendant",
      operation,
      purpose:
        operation === BOOK ? "patient_registration" : "attendant_registration",
      max_executions: 1,
    });
    await gateway.approveGrant(grantId);
  }

  async function form(workflow: string) {
    const token = await gateway.inputToken(workflow, BOOK, "write");
    return { token, ...(await hospital.slots(token)) };
  }

  return {
    session,
    gateway,
    wallet,
    hospital,
    runner,
    facts,
    visit,
    home,
    consentFor,
    book,
    stopVisit,
    refuse,
    cancelVisit,
    allow,
    form,
    async reason(workflow: string) {
      await facts(workflow);
      const token = readTokens.get(workflow);
      return token ? hospital.reason(token) : "";
    },
  };
}

export type Booking = ReturnType<typeof createBooking>;
export type VisitData = Awaited<ReturnType<Booking["visit"]>>;
export type HomeData = Awaited<ReturnType<Booking["home"]>>;
