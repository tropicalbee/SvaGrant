import { randomUUID } from "node:crypto";

import type {
  ChallengeBinding,
  IssuedReceipt,
  OperationRecord,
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
  const operations = new Map<string, OperationRecord>();
  const slotOwners = new Map<string, string>();
  const repository: Repository & { bookings(): number } = {
    migrate: () => Promise.resolve(),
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
      if (existing) return structuredClone(existing);
      const slot = input.slots.find((candidate) => !slotOwners.has(candidate));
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
      if (slot) slotOwners.set(slot, input.idempotencyKey);
      operations.set(input.idempotencyKey, record);
      return structuredClone(record);
    },
    findOperation(idempotencyKey) {
      return Promise.resolve(structuredClone(operations.get(idempotencyKey)));
    },
    bookings: () => slotOwners.size,
  };
  return { repository, patients, receipts, operations };
}
