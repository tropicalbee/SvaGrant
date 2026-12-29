import { randomUUID } from "node:crypto";

import { shortCode } from "../../../packages/service-kit/src/codes.js";

import {
  ExpiredAuthorizationError,
  type ChallengeBinding,
  type IssuedReceipt,
  type OperationRecord,
  type PassRecord,
  type Repository,
} from "../src/repository.js";

// Persistence substitute only: it enforces the same unique keys as the future pg schema.
export function memoryRepository() {
  const bindings = new Map<string, ChallengeBinding>();
  const consumedBindings = new Set<string>();
  const receipts = new Map<string, IssuedReceipt>();
  const links = new Map<string, string>();
  const passes = new Map<string, PassRecord>();
  const operations = new Map<string, OperationRecord>();
  const passTimes = new Map<string, Date>();
  const revoked = new Set<string>();
  const repository: Repository = {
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
    recordReceipt(receipt) {
      receipts.set(receipt.receiptRef, structuredClone(receipt));
      return Promise.resolve();
    },
    findReceipt(receiptRef) {
      return Promise.resolve(structuredClone(receipts.get(receiptRef)));
    },
    linkAppointment(workflowId, appointmentRef) {
      const existing = links.get(workflowId);
      if (existing !== undefined && existing !== appointmentRef)
        return Promise.resolve("CONFLICT");
      links.set(workflowId, appointmentRef);
      return Promise.resolve("LINKED");
    },
    findAppointmentLink(workflowId) {
      return Promise.resolve(links.get(workflowId));
    },
    revoke(workflowId) {
      revoked.add(workflowId);
      return Promise.resolve();
    },
    async issuePass(input) {
      // The yield stands in for database latency so concurrent callers interleave.
      await Promise.resolve();
      const existing = operations.get(input.idempotencyKey);
      if (existing) return structuredClone(existing);
      if (input.now() >= input.expiresAt) throw new ExpiredAuthorizationError();
      let record: OperationRecord;
      if (input.appointmentRef === undefined || revoked.has(input.workflowId)) {
        record = {
          idempotencyKey: input.idempotencyKey,
          status: "FAILED",
          code: "APPOINTMENT_NOT_LINKED",
          serviceResultRef: null,
        };
      } else {
        const pass: PassRecord = {
          passRef: randomUUID(),
          idempotencyKey: input.idempotencyKey,
          workflowId: input.workflowId,
          receiptRef: input.receiptRef,
          serviceSubjectRef: input.serviceSubjectRef,
          appointmentRef: input.appointmentRef,
          status: "ISSUED",
        };
        passes.set(input.idempotencyKey, pass);
        const taken = new Set([...operations.values()].map((o) => o.passCode));
        let passCode = shortCode();
        while (taken.has(passCode)) passCode = shortCode();
        passTimes.set(passCode, input.now());
        record = {
          idempotencyKey: input.idempotencyKey,
          status: "SUCCEEDED",
          code: null,
          serviceResultRef: pass.passRef,
          passCode,
        };
      }
      operations.set(input.idempotencyKey, record);
      return structuredClone(record);
    },
    passIsLive(passCode, issuedAfter) {
      const issued = passTimes.get(passCode);
      const pass = [...passes.values()].find(
        (row) =>
          operations.get(row.idempotencyKey)?.passCode === passCode &&
          !revoked.has(row.workflowId),
      );
      return Promise.resolve(
        issued !== undefined && issued > issuedAfter && pass !== undefined,
      );
    },
    findOperation(idempotencyKey) {
      return Promise.resolve(structuredClone(operations.get(idempotencyKey)));
    },
  };
  return { repository, bindings, receipts, links, passes, operations };
}
