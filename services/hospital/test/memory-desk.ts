import { randomUUID } from "node:crypto";

import { ACCOUNT_FAILURE_LIMIT } from "../../../packages/service-kit/src/login.js";
import type {
  DeskRepository,
  StaffAccount,
  StaffSession,
  VisitFacts,
} from "../src/desk-repository.js";

// Persistence substitute only: it keeps the same rules as the pg schema.
export function memoryDesk(hasIntents: (calendarRef: string) => boolean) {
  const staff = new Map<string, StaffAccount & { failures: number }>();
  const waiting = new Map<string, { failures: number; next: number }>();
  const staffSessions = new Map<string, StaffSession>();
  const sampleRows = new Map<string, VisitFacts & { calendarRef: string }>();
  const pair = (id: string, sourceHash: string) => `${id}:${sourceHash}`;
  function pairFailure(id: string, sourceHash: string, now: Date) {
    const failures = (waiting.get(pair(id, sourceHash))?.failures ?? 0) + 1;
    waiting.set(pair(id, sourceHash), {
      failures,
      next:
        failures >= 3
          ? now.getTime() +
            Math.min(2 ** Math.min(failures - 3, 10), 900) * 1000
          : 0,
    });
  }
  const byId = (id: string) => [...staff.values()].find((s) => s.id === id)!;
  const samples = (calendarRef: string) =>
    [...sampleRows.values()].filter((row) => row.calendarRef === calendarRef);
  const desk: DeskRepository = {
    createStaff(name, passwordHash) {
      if (staff.has(name)) return Promise.resolve(false);
      staff.set(name, {
        id: randomUUID(),
        name,
        passwordHash,
        lockedUntil: null,
        failures: 0,
      });
      return Promise.resolve(true);
    },
    findStaff: (name) => Promise.resolve(structuredClone(staff.get(name))),
    sourceAllowed: (id, sourceHash, now) =>
      Promise.resolve(
        (waiting.get(pair(id, sourceHash))?.next ?? 0) <= now.getTime(),
      ),
    recordFailure(id, sourceHash, now) {
      pairFailure(id, sourceHash, now);
      const account = byId(id);
      if (++account.failures >= ACCOUNT_FAILURE_LIMIT)
        account.lockedUntil = new Date(now.getTime() + 900000);
      return Promise.resolve();
    },
    recordPairFailure(id, sourceHash, now) {
      pairFailure(id, sourceHash, now);
      return Promise.resolve();
    },
    clearSource(id, sourceHash) {
      waiting.delete(pair(id, sourceHash));
      byId(id).failures = 0;
      return Promise.resolve();
    },
    saveStaffSession(session) {
      staffSessions.set(session.tokenHash, structuredClone(session));
      return Promise.resolve();
    },
    findStaffSession: (hash) =>
      Promise.resolve(structuredClone(staffSessions.get(hash))),
    touchStaffSession(hash, now) {
      staffSessions.get(hash)!.lastSeenAt = new Date(now);
      return Promise.resolve();
    },
    revokeStaffSession(hash, now) {
      staffSessions.get(hash)!.revokedAt = new Date(now);
      return Promise.resolve();
    },
    seedSamples(calendarRef, rows) {
      if (!samples(calendarRef).length && !hasIntents(calendarRef))
        for (const row of rows)
          sampleRows.set(row.visitId, {
            ...structuredClone(row),
            calendarRef,
          });
      return Promise.resolve();
    },
    samples: (calendarRef) =>
      Promise.resolve(
        samples(calendarRef).map((row) => {
          const { calendarRef: _, ...facts } = structuredClone(row);
          void _;
          return facts;
        }),
      ),
    decideSample(visitId, verified) {
      const row = sampleRows.get(visitId);
      if (!row || row.decided) return Promise.resolve(false);
      Object.assign(row, {
        decided: true,
        refused: !verified,
        checkedWith: "STAFF",
      });
      return Promise.resolve(true);
    },
  };
  return { desk, staff, staffSessions, sampleRows };
}
