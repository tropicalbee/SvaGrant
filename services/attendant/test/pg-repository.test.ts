import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { expect, test } from "vitest";

import { createPgRepository } from "../src/index.js";
import type { PassInput } from "../src/repository.js";

function recordingPool() {
  const calls: { sql: string; values: unknown[] }[] = [];
  const query = (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values: structuredClone(values) });
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  const pool = {
    query,
    connect: () => Promise.resolve({ query, release() {} }),
  } as unknown as Pool;
  return { pool, calls };
}

const passInput = (): PassInput => ({
  idempotencyKey: randomUUID(),
  workflowId: randomUUID(),
  receiptRef: randomUUID(),
  serviceSubjectRef: randomUUID(),
  appointmentRef: randomUUID(),
});

test("ATT-PG-01 PRIV-10 exported repository binds the appointment reference", async () => {
  const { pool, calls } = recordingPool();
  const input = passInput();
  const result = await createPgRepository(pool).issuePass(input);
  expect(result.status).toBe("SUCCEEDED");
  const insert = calls.find(({ sql }) =>
    sql.startsWith("INSERT INTO attendant_passes"),
  );
  expect(insert).toBeDefined();
  expect(insert!.sql).not.toContain(input.appointmentRef);
  expect(insert!.sql).toContain("VALUES ($1, $2, $3, $4, $5, $6)");
  expect(insert!.values).toEqual([
    result.serviceResultRef,
    input.idempotencyKey,
    input.workflowId,
    input.receiptRef,
    input.serviceSubjectRef,
    input.appointmentRef,
  ]);
  expect(calls.at(-1)?.sql).toBe("COMMIT");
});

test("ATT-PG-02 PRIV-10 receipt and pass SQL match fixed parameterized fixtures", async () => {
  const { pool, calls } = recordingPool();
  const current = createPgRepository(pool);
  const ref = randomUUID();
  expect(await current.findReceipt(ref)).toBeUndefined();
  const receipt = {
    receiptRef: ref,
    serviceSubjectRef: randomUUID(),
    workflowId: randomUUID(),
    operation: "issue_attendant_pass",
    result: "VERIFIED" as const,
  };
  await current.recordReceipt(receipt);
  const input = passInput();
  const issued = await current.issuePass(input);
  expect(issued.status).toBe("SUCCEEDED");
  expect(issued.serviceResultRef).toMatch(/^[0-9a-f-]{36}$/);
  expect(calls).toEqual([
    {
      sql: 'SELECT receipt_ref AS "receiptRef", service_subject_ref AS "serviceSubjectRef", workflow_id AS "workflowId", operation, result FROM attendant_receipts WHERE receipt_ref = $1',
      values: [ref],
    },
    {
      sql: `INSERT INTO attendant_receipts (receipt_ref, service_subject_ref, workflow_id, operation, result)
         VALUES ($1, $2, $3, $4, $5)`,
      values: [
        ref,
        receipt.serviceSubjectRef,
        receipt.workflowId,
        receipt.operation,
        receipt.result,
      ],
    },
    { sql: "BEGIN", values: [] },
    {
      sql: "SELECT pg_advisory_xact_lock(hashtext($1))",
      values: ["attendant-pass:" + input.idempotencyKey],
    },
    {
      sql: 'SELECT idempotency_key AS "idempotencyKey", status, code, service_result_ref AS "serviceResultRef" FROM attendant_operations WHERE idempotency_key = $1',
      values: [input.idempotencyKey],
    },
    {
      sql: `INSERT INTO attendant_operations (idempotency_key, status, code, service_result_ref)
           VALUES ($1, $2, $3, $4)`,
      values: [
        input.idempotencyKey,
        "SUCCEEDED",
        null,
        issued.serviceResultRef,
      ],
    },
    {
      sql: `INSERT INTO attendant_passes (pass_ref, idempotency_key, workflow_id, receipt_ref,
              service_subject_ref, appointment_ref) VALUES ($1, $2, $3, $4, $5, $6)`,
      values: [
        issued.serviceResultRef,
        input.idempotencyKey,
        input.workflowId,
        input.receiptRef,
        input.serviceSubjectRef,
        input.appointmentRef,
      ],
    },
    { sql: "COMMIT", values: [] },
  ]);
});
