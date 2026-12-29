import { randomUUID } from "node:crypto";
import {
  ExpiredAuthorizationError,
  InvalidIntentError,
  ReplayConflictError,
  TicketTakenError,
} from "../src/repository.js";
import { sharedCalendar } from "../src/visits.js";
import { memoryDesk } from "./memory-desk.js";

import type {
  ChallengeBinding,
  IssuedReceipt,
  OperationRecord,
  BookingRecord,
  InputBinding,
  IntentFields,
  PrivateIntent,
  IntentWrite,
  Repository,
} from "../src/repository.js";

export interface Patient {
  serviceSubjectRef: string;
  claims: Record<string, unknown>;
}

// Persistence substitute only: it enforces the same unique keys as the pg schema.
export function memoryRepository() {
  const bindings = new Map<string, ChallengeBinding>();
  const consumedBindings = new Set<string>();
  const receipts = new Map<string, IssuedReceipt>();
  const patients = new Map<string, Patient>();
  const operations = new Map<string, BookingRecord>();
  const operationWorkflows = new Map<string, string>();
  const operationTimes = new Map<string, Date>();
  const slotOwners = new Map<string, string>();
  const inputs = new Map<string, InputBinding>();
  const intents = new Map<string, PrivateIntent>();
  const bookedWorkflows = new Set<string>();
  const cancelledWorkflows = new Set<string>();
  function latest(workflowId: string, syncedOnly = true) {
    return [...intents.values()]
      .filter(
        (row) => row.workflowId === workflowId && (!syncedOnly || row.syncedAt),
      )
      .sort((a, b) => b.version - a.version)[0];
  }
  const calendars = new Map<string, string>();
  const calendarOf = (workflowId: string) =>
    calendars.get(workflowId) ??
    [...inputs.values()].find((row) => row.workflowId === workflowId)
      ?.calendarRef ??
    sharedCalendar;
  const slotKey = (slot: string, calendarRef = sharedCalendar) =>
    calendarRef === sharedCalendar ? slot : `${calendarRef} ${slot}`;
  const deskMemory = memoryDesk((calendarRef) =>
    [...calendars.values()].includes(calendarRef),
  );
  const repository: Repository & { bookings(): number } = {
    ...deskMemory.desk,
    migrate: () => Promise.resolve(),
    findByTicket(ticket) {
      return Promise.resolve(
        [...bindings.values()]
          .filter((binding) => binding.ticket === ticket)
          .reverse()
          .map((binding) => ({
            ...structuredClone(binding),
            consumed: consumedBindings.has(binding.challengeRef),
          })),
      );
    },
    calendarOf: (workflowId) => Promise.resolve(calendarOf(workflowId)),
    visitFacts({ calendarRef, workflowId }) {
      const workflows = [
        ...new Set([...intents.values()].map((row) => row.workflowId)),
      ].filter(
        (id) =>
          (!workflowId || id === workflowId) &&
          (!calendarRef || calendarOf(id) === calendarRef),
      );
      return Promise.resolve(
        workflows.flatMap((id) => {
          const intent = latest(id);
          if (!intent) return [];
          const ticketed = [...bindings.values()]
            .filter((binding) => binding.workflowId === id && binding.ticket)
            .sort(
              (a, b) =>
                Number(consumedBindings.has(a.challengeRef)) -
                  Number(consumedBindings.has(b.challengeRef)) ||
                b.ticketExpiresAt!.getTime() - a.ticketExpiresAt!.getTime(),
            )[0];
          const results = [...receipts.values()].filter(
            (receipt) => receipt.workflowId === id,
          );
          const receipt =
            results.find((row) => row.result === "VERIFIED") ?? results.at(-1);
          const claims = receipt
            ? patients.get(receipt.serviceSubjectRef)?.claims
            : undefined;
          const cancelled = cancelledWorkflows.has(id);
          const booked = bookedWorkflows.has(id) && !cancelled;
          // A new request at the desk replaces an earlier refusal.
          const asking = ticketed
            ? !consumedBindings.has(ticketed.challengeRef)
            : false;
          // Insertion order is age order: the last one is the newest.
          const newest = [...operationWorkflows]
            .filter(([, workflow]) => workflow === id)
            .at(-1)?.[0];
          const failed =
            newest !== undefined &&
            operations.get(newest)!.status === "FAILED" &&
            operationTimes.get(newest)! >= intent.syncedAt!;
          return [
            {
              visitId: intent.intentRef,
              department: intent.department,
              slot: intent.slot,
              reason: intent.reason,
              ticket: ticketed?.ticket ?? null,
              ticketExpiresAt: ticketed?.ticketExpiresAt ?? null,
              decided: ticketed
                ? consumedBindings.has(ticketed.challengeRef)
                : false,
              booked,
              cancelled,
              refused:
                !booked &&
                !cancelled &&
                (failed || (receipt?.result === "REJECTED" && !asking)),
              checkedWith: !receipt
                ? null
                : receipt.verificationMethod === "assisted_manual"
                  ? ("STAFF" as const)
                  : receipt.result === "VERIFIED"
                    ? ("DIGITAL_ID" as const)
                    : null,
              name: (claims?.full_name as string | undefined) ?? null,
              dateOfBirth:
                (claims?.date_of_birth as string | undefined) ?? null,
            },
          ];
        }),
      );
    },
    saveInput(binding) {
      if (inputs.has(binding.inputHash))
        throw new Error("Hospital storage operation failed");
      inputs.set(binding.inputHash, structuredClone(binding));
      return Promise.resolve();
    },
    findInput(hash) {
      return Promise.resolve(structuredClone(inputs.get(hash)));
    },
    availableSlots(slots, calendarRef) {
      return Promise.resolve(
        slots.filter((slot) => !slotOwners.has(slotKey(slot, calendarRef))),
      );
    },
    latestIntent(workflowId, syncedOnly = true) {
      return Promise.resolve(structuredClone(latest(workflowId, syncedOnly)));
    },
    findIntent(ref, version) {
      return Promise.resolve(structuredClone(intents.get(`${ref}:${version}`)));
    },
    saveIntent(
      workflowId: string,
      fields: IntentFields,
      calendarRef = sharedCalendar,
    ): Promise<IntentWrite> {
      const current = latest(workflowId, false);
      if (current && !current.syncedAt)
        return Promise.resolve({
          status: "PENDING",
          intent: structuredClone(current),
        });
      if (
        current &&
        current.department === fields.department &&
        current.slot === fields.slot &&
        current.reason === fields.reason
      )
        return Promise.resolve({
          status: "SAVED",
          intent: structuredClone(current),
        });
      if (current?.lockedAt || bookedWorkflows.has(workflowId))
        return Promise.resolve({ status: "CONFLICT" });
      if (slotOwners.has(slotKey(fields.slot, calendarRef)))
        return Promise.resolve({ status: "SLOT_UNAVAILABLE" });
      calendars.set(workflowId, calendarRef);
      const intent: PrivateIntent = {
        ...fields,
        intentRef: current?.intentRef ?? randomUUID(),
        version: (current?.version ?? 0) + 1,
        workflowId,
        syncedAt: null,
        lockedAt: null,
      };
      intents.set(
        `${intent.intentRef}:${intent.version}`,
        structuredClone(intent),
      );
      return Promise.resolve({
        status: "SAVED",
        intent: structuredClone(intent),
      });
    },
    markIntentSynced(ref, version, now) {
      const row = intents.get(`${ref}:${version}`);
      if (!row || (!row.syncedAt && bookedWorkflows.has(row.workflowId)))
        throw new Error("Hospital storage operation failed");
      if (row && !row.syncedAt) row.syncedAt = structuredClone(now);
      return Promise.resolve();
    },
    saveBinding(binding) {
      if (consumedBindings.has(binding.challengeRef))
        return Promise.resolve(false);
      if (
        binding.ticket &&
        [...bindings.values()].some(
          (other) =>
            other.ticket === binding.ticket &&
            other.challengeRef !== binding.challengeRef &&
            !consumedBindings.has(other.challengeRef),
        )
      )
        return Promise.reject(new TicketTakenError());
      bindings.set(binding.challengeRef, structuredClone(binding));
      return Promise.resolve(true);
    },
    markBindingConsumed(challengeRef) {
      consumedBindings.add(challengeRef);
      return Promise.resolve();
    },
    findBinding(challengeRef) {
      return Promise.resolve(structuredClone(bindings.get(challengeRef)));
    },
    recordReceipt(receipt, patient) {
      receipts.set(receipt.receiptRef, structuredClone(receipt));
      if (patient)
        patients.set(patient.serviceSubjectRef, structuredClone(patient));
      return Promise.resolve();
    },
    findReceipt(receiptRef) {
      return Promise.resolve(structuredClone(receipts.get(receiptRef)));
    },
    async book(input) {
      // The yield stands in for database latency so concurrent callers interleave.
      await Promise.resolve();
      const existing = operations.get(input.idempotencyKey);
      if (existing) {
        if (operationWorkflows.get(input.idempotencyKey) !== input.workflowId)
          throw new InvalidIntentError();
        if (
          existing.receiptRef !== input.receiptRef ||
          existing.serviceSubjectRef !== input.serviceSubjectRef
        )
          throw new ReplayConflictError();
        return {
          idempotencyKey: existing.idempotencyKey,
          status: existing.status,
          code: existing.code,
          serviceResultRef: existing.serviceResultRef,
        };
      }
      if (input.now() >= input.expiresAt) throw new ExpiredAuthorizationError();
      const intent = latest(input.workflowId);
      if (
        !intent ||
        intent.intentRef !== input.intentRef ||
        intent.version !== input.intentVersion ||
        intent.slot !== input.slot
      )
        throw new InvalidIntentError();
      const key = slotKey(input.slot, calendarOf(input.workflowId));
      const slot =
        cancelledWorkflows.has(input.workflowId) ||
        slotOwners.has(key) ||
        Date.parse(input.slot) <= input.now().getTime()
          ? undefined
          : input.slot;
      const record: OperationRecord = slot
        ? {
            idempotencyKey: input.idempotencyKey,
            status: "SUCCEEDED",
            code: null,
            serviceResultRef: randomUUID(),
          }
        : {
            idempotencyKey: input.idempotencyKey,
            status: "FAILED",
            code: "SLOT_UNAVAILABLE",
            serviceResultRef: null,
          };
      if (slot) {
        slotOwners.set(key, input.idempotencyKey);
        bookedWorkflows.add(input.workflowId);
        intent.lockedAt ??= new Date();
      }
      operations.set(input.idempotencyKey, {
        ...record,
        receiptRef: input.receiptRef,
        serviceSubjectRef: input.serviceSubjectRef,
      });
      operationWorkflows.set(input.idempotencyKey, input.workflowId);
      operationTimes.set(input.idempotencyKey, input.now());
      return structuredClone(record);
    },
    cancelVisit(workflowId, now) {
      if (cancelledWorkflows.has(workflowId))
        return Promise.resolve("CANCELLED" as const);
      if (!bookedWorkflows.has(workflowId))
        return Promise.resolve("NOT_FOUND" as const);
      const slot = latest(workflowId)!.slot;
      if (Date.parse(slot) <= now().getTime())
        return Promise.resolve("PASSED" as const);
      cancelledWorkflows.add(workflowId);
      slotOwners.delete(slotKey(slot, calendarOf(workflowId)));
      return Promise.resolve("CANCELLED" as const);
    },
    findOperation(idempotencyKey, workflowId) {
      if (workflowId && operationWorkflows.get(idempotencyKey) !== workflowId)
        return Promise.resolve(undefined);
      return Promise.resolve(structuredClone(operations.get(idempotencyKey)));
    },
    bookings: () => slotOwners.size,
  };
  return {
    ...deskMemory,
    repository,
    bindings,
    patients,
    receipts,
    operations,
    inputs,
    intents,
    slotOwners,
  };
}
