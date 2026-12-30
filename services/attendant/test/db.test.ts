import { randomBytes, randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";

import { createPgRepository } from "../src/pg-repository.js";
import type { PassInput, Repository } from "../src/repository.js";

let pool: pg.Pool;
let repository: Repository;

beforeAll(async () => {
  const connectionString = process.env.SVAGRANT_TEST_DATABASE_URL;
  if (!connectionString)
    throw new Error("SVAGRANT_TEST_DATABASE_URL is required");
  const schema = `attendant_test_${randomBytes(12).toString("hex")}`;
  const admin = new pg.Pool({ connectionString });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  pool = new pg.Pool({
    connectionString,
    max: 10,
    options: `-c search_path=${schema}`,
  });
  repository = createPgRepository(pool);
  await repository.migrate();
  await repository.migrate();
});
afterAll(async () => {
  if (pool) await pool.end();
});

async function passInput(
  workflowId: string = randomUUID(),
): Promise<PassInput> {
  const receipt = {
    receiptRef: randomUUID(),
    serviceSubjectRef: randomUUID(),
    workflowId,
    operation: "issue_attendant_pass",
    result: "VERIFIED" as const,
  };
  await repository.recordReceipt(receipt);
  return {
    idempotencyKey: randomUUID(),
    workflowId,
    receiptRef: receipt.receiptRef,
    serviceSubjectRef: receipt.serviceSubjectRef,
    appointmentRef: randomUUID(),
    expiresAt: new Date(Date.now() + 60_000),
    now: () => new Date(),
  };
}
const since = () => new Date(Date.now() - 3600_000);

test("H4-PASS SQL: a pass has one code, replayed with its outcome and live until the limit", async () => {
  const input = await passInput();
  const issued = await repository.issuePass(input);
  expect(issued.status).toBe("SUCCEEDED");
  expect(issued.passCode).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}$/);
  expect(await repository.issuePass(input)).toEqual(issued);
  expect(await repository.findOperation(input.idempotencyKey)).toEqual(issued);
  expect(await repository.passIsLive(issued.passCode!, since())).toBe(true);
  expect(
    await repository.passIsLive(
      issued.passCode!,
      new Date(Date.now() + 3600_000),
    ),
  ).toBe(false);
});

test("AUTH revoke SQL: the pass is dead, no new one is made, others stay", async () => {
  const input = await passInput();
  const issued = await repository.issuePass(input);
  const other = await repository.issuePass(await passInput());
  await repository.revoke(input.workflowId);
  await repository.revoke(input.workflowId);
  expect(await repository.passIsLive(issued.passCode!, since())).toBe(false);
  expect(await repository.passIsLive(other.passCode!, since())).toBe(true);
  expect(
    await repository.issuePass(await passInput(input.workflowId)),
  ).toMatchObject({ status: "FAILED", code: "APPOINTMENT_NOT_LINKED" });
});

test("AUTH revoke SQL: a pass made at the same moment is never live afterwards", async () => {
  for (let round = 0; round < 5; round++) {
    const input = await passInput();
    const [record] = await Promise.all([
      repository.issuePass(input),
      repository.revoke(input.workflowId),
    ]);
    if (record.passCode)
      expect(await repository.passIsLive(record.passCode, since())).toBe(false);
    else expect(record.status).toBe("FAILED");
  }
});
