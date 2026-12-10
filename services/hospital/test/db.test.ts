import { createHash, randomBytes, randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";

import {
  createPgRepository,
  type IssuedReceipt,
  type Repository,
} from "../src/repository.js";

let pool: pg.Pool;
let repository: Repository;
const freshSlots = (count: number) =>
  Array.from({ length: count }, () => `slot-${randomUUID()}`);

beforeAll(async () => {
  const connectionString = process.env.SVAGRANT_TEST_DATABASE_URL;
  if (!connectionString)
    throw new Error("SVAGRANT_TEST_DATABASE_URL is required");
  const schema = `hospital_test_${randomBytes(12).toString("hex")}`;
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

async function receipt(
  result: "VERIFIED" | "REJECTED" = "VERIFIED",
  withPatient = false,
): Promise<IssuedReceipt> {
  const issued: IssuedReceipt = {
    receiptRef: randomUUID(),
    serviceSubjectRef: randomUUID(),
    workflowId: randomUUID(),
    operation: "book_appointment",
    result,
  };
  await repository.recordReceipt(
    issued,
    withPatient
      ? {
          serviceSubjectRef: issued.serviceSubjectRef,
          claims: { full_name: "TEST_PRIVATE_DB_NAME" },
        }
      : undefined,
  );
  return issued;
}
const input = (
  issued: IssuedReceipt,
  slots: string[],
  idempotencyKey = randomUUID(),
) => ({
  idempotencyKey,
  receiptRef: issued.receiptRef,
  serviceSubjectRef: issued.serviceSubjectRef,
  workflowId: issued.workflowId,
  slots,
});

test("challenge bindings round-trip", async () => {
  const nonce = randomBytes(32).toString("base64url");
  const binding = {
    challengeRef: randomUUID(),
    nonceSha256: createHash("sha256").update(nonce).digest("hex"),
    consentRequestId: randomUUID(),
    verificationRequestId: randomUUID(),
    workflowId: randomUUID(),
    operation: "book_appointment",
    policyVersion: "1.0.0",
    requiredClaims: ["full_name", "date_of_birth"],
  };
  expect(await repository.saveBinding(binding)).toBe(true);
  expect(await repository.findBinding(binding.challengeRef)).toEqual({
    ...binding,
    verificationMethod: "sd_jwt_demo",
  });
  const stored = await pool.query<Record<string, unknown>>(
    "SELECT * FROM hospital_challenge_bindings WHERE challenge_ref = $1",
    [binding.challengeRef],
  );
  expect(stored.rows).toHaveLength(1);
  expect(stored.rows[0]!.nonce_sha256).toBe(binding.nonceSha256);
  expect(stored.rows[0]).not.toHaveProperty("nonce");
  for (const value of Object.values(stored.rows[0]!))
    expect(String(value)).not.toContain(nonce);
  expect(await repository.findBinding(randomUUID())).toBeUndefined();
  const replacement = {
    ...binding,
    nonceSha256: createHash("sha256").update(randomBytes(32)).digest("hex"),
  };
  expect(await repository.saveBinding(replacement)).toBe(true);
  expect(await repository.findBinding(binding.challengeRef)).toEqual({
    ...replacement,
    verificationMethod: "sd_jwt_demo",
  });
  await repository.markBindingConsumed(binding.challengeRef);
  expect(await repository.saveBinding(binding)).toBe(false);
  expect(await repository.findBinding(binding.challengeRef)).toEqual({
    ...replacement,
    verificationMethod: "sd_jwt_demo",
  });
});

test("an assisted_manual binding round-trips with its verification method", async () => {
  const binding = {
    challengeRef: randomUUID(),
    nonceSha256: createHash("sha256").update(randomBytes(32)).digest("hex"),
    consentRequestId: randomUUID(),
    verificationRequestId: randomUUID(),
    workflowId: randomUUID(),
    operation: "book_appointment",
    policyVersion: "1.0.0",
    requiredClaims: ["full_name"],
    verificationMethod: "assisted_manual" as const,
  };
  expect(await repository.saveBinding(binding)).toBe(true);
  expect(await repository.findBinding(binding.challengeRef)).toEqual(binding);
  const stored = await pool.query<{ verification_method: string }>(
    "SELECT verification_method FROM hospital_challenge_bindings WHERE challenge_ref = $1",
    [binding.challengeRef],
  );
  expect(stored.rows).toHaveLength(1);
  expect(stored.rows[0]!.verification_method).toBe("assisted_manual");
});

test("receipts and patient claims are stored together and a receipt ref cannot repeat", async () => {
  const issued = await receipt("VERIFIED", true);
  expect(await repository.findReceipt(issued.receiptRef)).toEqual(issued);
  const stored = await pool.query<{ claims: Record<string, unknown> }>(
    "SELECT claims FROM hospital_patients WHERE service_subject_ref = $1",
    [issued.serviceSubjectRef],
  );
  expect(stored.rows[0]!.claims).toEqual({ full_name: "TEST_PRIVATE_DB_NAME" });
  await expect(repository.recordReceipt(issued)).rejects.toThrow(
    "Hospital storage operation failed",
  );
  expect(await repository.findReceipt(randomUUID())).toBeUndefined();
});

test("AUTH-05: the same idempotency key books one slot and returns the stored result", async () => {
  const issued = await receipt();
  const slots = freshSlots(2);
  const key = randomUUID();
  const first = await repository.book(input(issued, slots, key));
  const second = await repository.book(input(issued, slots, key));
  expect(first.status).toBe("SUCCEEDED");
  expect(second).toEqual(first);
  expect(await repository.findOperation(key)).toEqual(first);
  const rows = await pool.query(
    "SELECT 1 FROM hospital_bookings WHERE idempotency_key = $1",
    [key],
  );
  expect(rows.rowCount).toBe(1);
});

test("AUTH-12: concurrent calls with one key give one booking", async () => {
  const issued = await receipt();
  const slots = freshSlots(3);
  const key = randomUUID();
  const same = await Promise.all([
    repository.book(input(issued, slots, key)),
    repository.book(input(issued, slots, key)),
    repository.book(input(issued, slots, key)),
  ]);
  expect(new Set(same.map((record) => record.serviceResultRef)).size).toBe(1);
  const booked = await pool.query(
    "SELECT 1 FROM hospital_bookings WHERE slot = ANY($1)",
    [slots],
  );
  expect(booked.rowCount).toBe(1);
});

test("AUTH-12: concurrent calls with different keys never double-book a slot", async () => {
  const issued = await receipt();
  const slots = freshSlots(2);
  const results = await Promise.all(
    Array.from({ length: 5 }, () => repository.book(input(issued, slots))),
  );
  expect(
    results.filter((record) => record.status === "SUCCEEDED"),
  ).toHaveLength(2);
  expect(
    results.filter((record) => record.code === "SLOT_UNAVAILABLE"),
  ).toHaveLength(3);
  const booked = await pool.query(
    "SELECT 1 FROM hospital_bookings WHERE slot = ANY($1)",
    [slots],
  );
  expect(booked.rowCount).toBe(2);
});

test("a full day gives SLOT_UNAVAILABLE and the failure is stored for its key", async () => {
  const issued = await receipt();
  const key = randomUUID();
  const failed = await repository.book(input(issued, [], key));
  expect(failed).toEqual({
    idempotencyKey: key,
    status: "FAILED",
    code: "SLOT_UNAVAILABLE",
    serviceResultRef: null,
  });
  expect(await repository.findOperation(key)).toEqual(failed);
  expect(await repository.findOperation(randomUUID())).toBeUndefined();
});

test("the database refuses a booking that names no stored receipt", async () => {
  const orphan = {
    receiptRef: randomUUID(),
    serviceSubjectRef: randomUUID(),
    workflowId: randomUUID(),
    operation: "book_appointment",
    result: "VERIFIED" as const,
  };
  await expect(repository.book(input(orphan, freshSlots(1)))).rejects.toThrow(
    "Hospital storage operation failed",
  );
});
