import { randomUUID } from "node:crypto";
import {
  ExpiredAuthorizationError,
  InvalidIntentError,
  ReplayConflictError,
} from "../src/repository.js";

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
  const slotOwners = new Map<string, string>();
  const inputs = new Map<string, InputBinding>();
  const intents = new Map<string, PrivateIntent>();
  const bookedWorkflows = new Set<string>();
  function latest(workflowId: string, syncedOnly = true) {
    return [...intents.values()]
      .filter(
        (row) => row.workflowId === workflowId && (!syncedOnly || row.syncedAt),
      )
      .sort((a, b) => b.version - a.version)[0];
  }
  const repository: Repository & { bookings(): number } = {
    migrate: () => Promise.resolve(),
    saveInput(binding) {
      if (inputs.has(binding.inputHash))
        throw new Error("Hospital storage operation failed");
      inputs.set(binding.inputHash, structuredClone(binding));
      return Promise.resolve();
    },
    findInput(hash) {
      return Promise.resolve(structuredClone(inputs.get(hash)));
    },
    availableSlots(slots) {
      return Promise.resolve(slots.filter((slot) => !slotOwners.has(slot)));
    },
    latestIntent(workflowId, syncedOnly = true) {
      return Promise.resolve(structuredClone(latest(workflowId, syncedOnly)));
    },
    findIntent(ref, version) {
      return Promise.resolve(structuredClone(intents.get(`${ref}:${version}`)));
    },
    saveIntent(workflowId: string, fields: IntentFields): Promise<IntentWrite> {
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
      if (slotOwners.has(fields.slot))
        return Promise.resolve({ status: "SLOT_UNAVAILABLE" });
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
      const slot = slotOwners.has(input.slot) ? undefined : input.slot;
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
        slotOwners.set(slot, input.idempotencyKey);
        bookedWorkflows.add(input.workflowId);
        intent.lockedAt ??= new Date();
      }
      operations.set(input.idempotencyKey, {
        ...record,
        receiptRef: input.receiptRef,
        serviceSubjectRef: input.serviceSubjectRef,
      });
      operationWorkflows.set(input.idempotencyKey, input.workflowId);
      return structuredClone(record);
    },
    findOperation(idempotencyKey, workflowId) {
      if (workflowId && operationWorkflows.get(idempotencyKey) !== workflowId)
        return Promise.resolve(undefined);
      return Promise.resolve(structuredClone(operations.get(idempotencyKey)));
    },
    bookings: () => slotOwners.size,
  };
  return {
    repository,
    patients,
    receipts,
    operations,
    inputs,
    intents,
    slotOwners,
  };
}
