import { randomBytes, randomUUID } from "node:crypto";

import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  onRequestAsyncHookHandler,
} from "fastify";

import { shortCode } from "../../../packages/service-kit/src/codes.js";
import {
  createLoginGuard,
  hashSource,
  tokenHash,
} from "../../../packages/service-kit/src/login.js";
import type { StaffSession, VisitFacts } from "./desk-repository.js";
import type { ChallengeBinding, Repository } from "./repository.js";
import { sharedCalendar, upcomingSlots } from "./visits.js";

const idleMs = 15 * 60 * 1000;
const lifetimeMs = 8 * 60 * 60 * 1000;
const pageSize = 20;

const uuidSchema = {
  type: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
};
const noQuery = {
  type: "object",
  additionalProperties: false,
  properties: {},
};
const body = (properties: object) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const idParams = body({ id: uuidSchema });

// The waiting ticket made for a practice desk, and three visits already done.
export function sampleVisits(now: Date): VisitFacts[] {
  const slots = upcomingSlots(now);
  // As for a real visit, only a digital ID gives a name and a date of birth.
  const visit = (
    index: number,
    name: string | null,
    department: string,
    state: "WAITING" | "BOOKED" | "REFUSED",
    checkedWith: VisitFacts["checkedWith"],
  ): VisitFacts => ({
    visitId: randomUUID(),
    department,
    slot: slots[index]!,
    reason: "Made-up visit for practice",
    ticket: state === "WAITING" ? shortCode() : null,
    ticketExpiresAt:
      state === "WAITING" ? new Date(now.getTime() + 24 * 3600_000) : null,
    decided: state !== "WAITING",
    booked: state === "BOOKED",
    refused: state === "REFUSED",
    checkedWith,
    name,
    dateOfBirth: name ? "1970-01-01" : null,
  });
  return [
    visit(0, null, "general", "WAITING", null),
    visit(1, "Sample Ravi", "cardiology", "BOOKED", "DIGITAL_ID"),
    visit(2, null, "eye", "BOOKED", "STAFF"),
    visit(3, null, "ent", "REFUSED", "STAFF"),
  ];
}

// CHECKED: staff accepted the ID, and the booking has not happened yet.
const statusOf = (facts: VisitFacts) =>
  facts.cancelled
    ? "CANCELLED"
    : facts.booked
      ? "BOOKED"
      : facts.refused
        ? "REFUSED"
        : facts.decided && facts.checkedWith === "STAFF"
          ? "CHECKED"
          : "WAITING";
const visitOf = (facts: VisitFacts) => ({
  visit_id: facts.visitId,
  ticket: facts.ticket,
  name: facts.name,
  department: facts.department,
  slot: facts.slot,
  status: statusOf(facts),
  checked_with: facts.checkedWith,
});
const open = (facts: VisitFacts, now: Date) =>
  facts.ticket !== null &&
  !facts.decided &&
  statusOf(facts) === "WAITING" &&
  facts.ticketExpiresAt! > now;
// Staff can do nothing with an unfinished visit or a ticket that ran out.
const shown = (facts: VisitFacts, now: Date) =>
  statusOf(facts) !== "WAITING" || open(facts, now);
const rank = (facts: VisitFacts) =>
  ({ WAITING: 0, CHECKED: 1, BOOKED: 2, REFUSED: 2, CANCELLED: 2 })[
    statusOf(facts)
  ];
const countsOf = (all: VisitFacts[]) => {
  const count = (...statuses: string[]) =>
    all.filter((facts) => statuses.includes(statusOf(facts))).length;
  return {
    waiting: count("WAITING", "CHECKED"),
    booked: count("BOOKED"),
    refused: count("REFUSED"),
  };
};

export interface StaffOptions {
  repository: Repository;
  clock: () => Date;
  // Keys the stored hash of a source address.
  sourceKey: Buffer;
  requireGateway: onRequestAsyncHookHandler;
  // The officer's completion of one assisted request.
  complete: (
    binding: ChallengeBinding,
    outcome: "VERIFIED" | "REJECTED",
  ) => Promise<"OK" | "CONFLICT" | "RECEIPT_DELIVERY_FAILED">;
  checkPass: (passCode: string) => Promise<boolean | undefined>;
  fail: (reply: FastifyReply, status: number, code: string) => FastifyReply;
}

export function registerStaffRoutes(
  app: FastifyInstance,
  {
    repository,
    clock,
    sourceKey,
    requireGateway,
    complete,
    checkPass,
    fail,
  }: StaffOptions,
): void {
  const attempt = createLoginGuard(repository);
  const sessions = new WeakMap<FastifyRequest, StaffSession>();

  async function startSession(name: string, calendarRef: string, now: Date) {
    const token = `sgk_${randomBytes(32).toString("base64url")}`;
    await repository.saveStaffSession({
      tokenHash: tokenHash(token),
      name,
      calendarRef,
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
    });
    return {
      token,
      expires_at: new Date(now.getTime() + lifetimeMs).toISOString(),
    };
  }

  async function requireStaff(request: FastifyRequest, reply: FastifyReply) {
    const match = /^Bearer (sgk_[A-Za-z0-9_-]{43})$/.exec(
      request.headers.authorization ?? "",
    );
    const hash = tokenHash(match?.[1] ?? "");
    const session = match ? await repository.findStaffSession(hash) : undefined;
    if (!session) return fail(reply, 401, "UNAUTHENTICATED");
    const now = clock();
    if (
      session.revokedAt ||
      now.getTime() - session.lastSeenAt.getTime() >= idleMs ||
      now.getTime() - session.createdAt.getTime() >= lifetimeMs
    )
      return fail(reply, 401, "SESSION_ENDED");
    // What the page repeats by itself is nobody using the session. The header
    // can only let a session end sooner, never keep it open longer.
    if (
      request.routeOptions.url !== "/staff/desk" &&
      request.headers["x-unattended"] === undefined
    )
      await repository.touchStaffSession(hash, now);
    sessions.set(request, session);
    return undefined;
  }

  // One calendar only: the session's.
  // shortcut: reads the whole calendar for every desk call and pages in memory;
  // page in SQL once one calendar holds thousands of visits.
  async function visits(request: FastifyRequest): Promise<VisitFacts[]> {
    const { calendarRef } = sessions.get(request)!;
    const now = clock();
    return [
      ...(await repository.visitFacts({ calendarRef })),
      ...(await repository.samples(calendarRef)),
    ]
      .filter((facts) => shown(facts, now))
      .sort(
        (a, b) =>
          rank(a) - rank(b) ||
          a.slot.localeCompare(b.slot) ||
          a.visitId.localeCompare(b.visitId),
      );
  }

  app.register((staff, _options, registered) => {
    staff.addHook("onRequest", (_request, reply, done) => {
      reply.header("Cache-Control", "no-store");
      done();
    });

    staff.post<{ Body: { staff_name: string; password: string } }>(
      "/staff/sessions",
      {
        config: { rateLimit: "sign-in" },
        bodyLimit: 1024,
        schema: {
          querystring: noQuery,
          body: body({
            staff_name: { type: "string", minLength: 1, maxLength: 64 },
            password: { type: "string", minLength: 1, maxLength: 256 },
          }),
        },
      },
      async (request, reply) => {
        const now = clock();
        const account = await repository.findStaff(request.body.staff_name);
        const sourceHash = hashSource(sourceKey, request.ip);
        const session = await attempt(
          account,
          sourceHash,
          request.body.password,
          now,
          async () => {
            await repository.clearSource(account!.id, sourceHash);
            const opened = await startSession(
              account!.name,
              sharedCalendar,
              now,
            );
            return { ...opened, name: account!.name };
          },
        );
        if (!session) return fail(reply, 401, "AUTHENTICATION_FAILED");
        return reply.code(201).send(session);
      },
    );

    staff.post<{ Body: { calendar_ref: string } }>(
      "/staff/practice-sessions",
      {
        config: { rateLimit: false },
        onRequest: requireGateway,
        bodyLimit: 1024,
        schema: {
          querystring: noQuery,
          body: body({ calendar_ref: uuidSchema }),
        },
      },
      async (request, reply) => {
        const { calendar_ref: calendarRef } = request.body;
        // The shared calendar holds real visits; no practice desk sees it.
        if (calendarRef === sharedCalendar)
          return fail(reply, 422, "VALIDATION_ERROR");
        const now = clock();
        await repository.seedSamples(calendarRef, sampleVisits(now));
        return reply
          .code(201)
          .send(await startSession("Practice desk", calendarRef, now));
      },
    );

    staff.delete(
      "/staff/sessions/current",
      { onRequest: requireStaff, schema: { querystring: noQuery } },
      async (request, reply) => {
        await repository.revokeStaffSession(
          sessions.get(request)!.tokenHash,
          clock(),
        );
        return reply.code(204).send();
      },
    );

    // Says whether a pass is good, never whose it is or for which visit.
    staff.post<{ Body: { pass_code: string } }>(
      "/staff/passes/check",
      {
        config: { rateLimit: "sign-in" },
        onRequest: requireStaff,
        bodyLimit: 1024,
        schema: {
          querystring: noQuery,
          body: body({ pass_code: { type: "string", maxLength: 16 } }),
        },
      },
      async (request, reply) => {
        const valid = await checkPass(request.body.pass_code);
        if (valid === undefined)
          return fail(reply, 502, "PASS_CHECK_UNAVAILABLE");
        return { valid };
      },
    );

    staff.get(
      "/staff/desk",
      { onRequest: requireStaff, schema: { querystring: noQuery } },
      async (request) => {
        const now = clock();
        const all = await visits(request);
        const waiting = all
          .filter((facts) => open(facts, now))
          .sort(
            (a, b) =>
              a.ticketExpiresAt!.getTime() - b.ticketExpiresAt!.getTime(),
          );
        // Booked visits are already in order of time.
        const next = all.find(
          (facts) =>
            statusOf(facts) === "BOOKED" &&
            Date.parse(facts.slot) > now.getTime(),
        );
        return {
          waiting: waiting.map((facts) => ({
            ticket: facts.ticket,
            department: facts.department,
            slot: facts.slot,
            expires_at: facts.ticketExpiresAt!.toISOString(),
          })),
          next: next ? visitOf(next) : null,
          counts: countsOf(all),
        };
      },
    );

    staff.get<{
      Querystring: { status?: string; q?: string; cursor?: string };
    }>(
      "/staff/visits",
      {
        onRequest: requireStaff,
        schema: {
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
              status: { enum: ["all", "waiting", "booked", "refused"] },
              q: { type: "string", maxLength: 64 },
              cursor: { type: "string", pattern: "^[0-9]{1,6}$" },
            },
          },
        },
      },
      async (request) => {
        const { status = "all", q = "", cursor = "0" } = request.query;
        const all = await visits(request);
        const needle = q.toLowerCase();
        const matched = all.filter(
          (facts) =>
            (status === "all" ||
              statusOf(facts).toLowerCase() === status ||
              (status === "waiting" && statusOf(facts) === "CHECKED")) &&
            (!needle ||
              [facts.ticket, facts.name].some((value) =>
                value?.toLowerCase().includes(needle),
              )),
        );
        const start = Number(cursor);
        return {
          items: matched.slice(start, start + pageSize).map(visitOf),
          next_cursor:
            start + pageSize < matched.length ? String(start + pageSize) : null,
          counts: countsOf(all),
        };
      },
    );

    const one = async (request: FastifyRequest) => {
      const { id } = request.params as { id: string };
      return (await visits(request)).find((facts) => facts.visitId === id);
    };
    const detail = {
      onRequest: requireStaff,
      schema: { querystring: noQuery, params: idParams },
    };

    staff.get("/staff/visits/:id", detail, async (request, reply) => {
      const facts = await one(request);
      if (!facts) return fail(reply, 404, "NOT_FOUND");
      return { ...visitOf(facts), date_of_birth: facts.dateOfBirth };
    });

    staff.get("/staff/visits/:id/reason", detail, async (request, reply) => {
      const facts = await one(request);
      if (!facts) return fail(reply, 404, "NOT_FOUND");
      return { reason: facts.reason };
    });

    staff.post<{
      Params: { ticket: string };
      Body: { outcome: "VERIFIED" | "REJECTED" };
    }>(
      "/staff/tickets/:ticket/decision",
      {
        onRequest: requireStaff,
        bodyLimit: 1024,
        schema: {
          querystring: noQuery,
          params: body({ ticket: { type: "string", maxLength: 16 } }),
          body: body({ outcome: { enum: ["VERIFIED", "REJECTED"] } }),
        },
      },
      async (request, reply) => {
        const ticket = request.params.ticket.toUpperCase();
        const { outcome } = request.body;
        const { calendarRef } = sessions.get(request)!;
        const now = clock();
        let ended = false;
        for (const binding of await repository.findByTicket(ticket)) {
          if ((await repository.calendarOf(binding.workflowId)) !== calendarRef)
            continue;
          if (binding.consumed || binding.ticketExpiresAt! <= now) {
            ended = true;
            continue;
          }
          const done = await complete(binding, outcome);
          if (done === "CONFLICT") return fail(reply, 409, "TICKET_ENDED");
          if (done !== "OK") return fail(reply, 502, done);
          return { result: outcome };
        }
        for (const sample of await repository.samples(calendarRef)) {
          if (sample.ticket !== ticket) continue;
          if (
            open(sample, now) &&
            (await repository.decideSample(
              sample.visitId,
              outcome === "VERIFIED",
            ))
          )
            return { result: outcome };
          ended = true;
        }
        return ended
          ? fail(reply, 409, "TICKET_ENDED")
          : fail(reply, 404, "NOT_FOUND");
      },
    );
    registered();
  });
}
