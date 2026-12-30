import { createHash, randomBytes, randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";

import {
  createPgRepository,
  ExpiredAuthorizationError,
  ReplayConflictError,
  TicketTakenError,
  type IssuedReceipt,
  type Repository,
} from "../src/repository.js";
import { sampleVisits } from "../src/staff.js";
import { sharedCalendar } from "../src/visits.js";
import { buildHospitalApp } from "../src/app.js";
import { makeHarness, now, requiredClaims, sha256 } from "./support.js";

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
const input = async (
  issued: IssuedReceipt,
  slot: string,
  idempotencyKey = randomUUID(),
) => {
  let intent = await repository.latestIntent(issued.workflowId);
  if (!intent) {
    const saved = await repository.saveIntent(issued.workflowId, {
      department: "TEST_PRIVATE_DB_DEPARTMENT",
      slot,
      reason: null,
    });
    if (!("intent" in saved)) throw new Error("Intent seed failed");
    await repository.markIntentSynced(
      saved.intent.intentRef,
      saved.intent.version,
      new Date(),
    );
    intent = saved.intent;
  }
  return {
    idempotencyKey,
    receiptRef: issued.receiptRef,
    serviceSubjectRef: issued.serviceSubjectRef,
    workflowId: issued.workflowId,
    slot,
    intentRef: intent.intentRef,
    intentVersion: intent.version,
    expiresAt: new Date(Date.now() + 60_000),
    now: () => new Date(),
  };
};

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
  const first = await repository.book(await input(issued, slots[0]!, key));
  const second = await repository.book(await input(issued, slots[0]!, key));
  expect(first.status).toBe("SUCCEEDED");
  expect(second).toEqual(first);
  expect(await repository.findOperation(key)).toEqual({
    ...first,
    receiptRef: issued.receiptRef,
    serviceSubjectRef: issued.serviceSubjectRef,
  });
  const rows = await pool.query(
    "SELECT 1 FROM hospital_bookings WHERE idempotency_key = $1",
    [key],
  );
  expect(rows.rowCount).toBe(1);
});

test("HOSP-IDEM-04 AUTH-05 PostgreSQL refuses a changed receipt without a write", async () => {
  const issued = await receipt();
  const prepared = await input(issued, freshSlots(1)[0]!);
  const first = await repository.book(prepared);
  const before = await pool.query(
    "SELECT * FROM hospital_bookings WHERE idempotency_key = $1",
    [prepared.idempotencyKey],
  );
  const replacement = { ...issued, receiptRef: randomUUID() };
  await repository.recordReceipt(replacement);
  await expect(
    repository.book({ ...prepared, receiptRef: replacement.receiptRef }),
  ).rejects.toBeInstanceOf(ReplayConflictError);
  const after = await pool.query(
    "SELECT * FROM hospital_bookings WHERE idempotency_key = $1",
    [prepared.idempotencyKey],
  );
  expect(after.rows).toEqual(before.rows);
  expect(after.rowCount).toBe(1);
  expect(await repository.book(prepared)).toEqual(first);
});

test("AUTH-12: concurrent calls with one key give one booking", async () => {
  const issued = await receipt();
  const slots = freshSlots(3);
  const key = randomUUID();
  const prepared = await input(issued, slots[0]!, key);
  const same = await Promise.all([
    repository.book(prepared),
    repository.book(prepared),
    repository.book(prepared),
  ]);
  expect(new Set(same.map((record) => record.serviceResultRef)).size).toBe(1);
  const booked = await pool.query(
    "SELECT 1 FROM hospital_bookings WHERE slot = ANY($1)",
    [slots],
  );
  expect(booked.rowCount).toBe(1);
});

test("AUTH-12: concurrent calls with different keys never double-book a slot", async () => {
  const slots = freshSlots(2);
  const prepared = await Promise.all(
    Array.from({ length: 5 }, async (_, index) =>
      input(await receipt(), slots[index % slots.length]!),
    ),
  );
  const results = await Promise.all(
    prepared.map((row) => repository.book(row)),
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
  const slot = freshSlots(1)[0]!;
  expect((await repository.book(await input(issued, slot))).status).toBe(
    "SUCCEEDED",
  );
  const failed = await repository.book(await input(issued, slot, key));
  expect(failed).toEqual({
    idempotencyKey: key,
    status: "FAILED",
    code: "SLOT_UNAVAILABLE",
    serviceResultRef: null,
  });
  expect(await repository.findOperation(key)).toEqual({
    ...failed,
    receiptRef: issued.receiptRef,
    serviceSubjectRef: issued.serviceSubjectRef,
  });
  expect(await repository.findOperation(randomUUID())).toBeUndefined();
});

test("ISSUE-056: an expired authorization books nothing, and a stored booking is still returned", async () => {
  const issued = await receipt();
  const slot = freshSlots(1)[0]!;
  const booking = await input(issued, slot);
  const late = { ...booking, expiresAt: new Date(Date.now() - 1000) };
  await expect(repository.book(late)).rejects.toBeInstanceOf(
    ExpiredAuthorizationError,
  );
  expect(
    await repository.findOperation(booking.idempotencyKey),
  ).toBeUndefined();
  const first = await repository.book(booking);
  expect(await repository.book(late)).toEqual(first);
});

test("the database refuses a booking that names no stored receipt", async () => {
  const orphan = {
    receiptRef: randomUUID(),
    serviceSubjectRef: randomUUID(),
    workflowId: randomUUID(),
    operation: "book_appointment",
    result: "VERIFIED" as const,
  };
  await expect(
    repository.book(await input(orphan, freshSlots(1)[0]!)),
  ).rejects.toThrow("Hospital storage operation failed");
});

test("AUTH-13: intent inputs and immutable versions round trip, and only booking locks", async () => {
  const workflowId = randomUUID();
  const token = "sgi_" + randomBytes(32).toString("base64url");
  const inputHash = createHash("sha256").update(token).digest("hex");
  const binding = {
    inputHash,
    workflowId,
    operation: "book_appointment",
    expiresAt: new Date(Date.now() + 900000),
  };
  await repository.saveInput(binding);
  expect(await repository.findInput(inputHash)).toEqual({
    ...binding,
    calendarRef: sharedCalendar,
    mode: "write",
  });
  const rows = await pool.query(
    "SELECT * FROM hospital_intent_inputs WHERE input_hash = $1",
    [inputHash],
  );
  expect(JSON.stringify(rows.rows)).not.toContain(token);
  const slot = freshSlots(1)[0]!;
  const first = await repository.saveIntent(workflowId, {
    department: "TEST_PRIVATE_DB_ONE",
    slot,
    reason: null,
  });
  expect(first.status).toBe("SAVED");
  if (!("intent" in first)) throw new Error("Intent missing");
  expect(await repository.latestIntent(workflowId)).toBeUndefined();
  expect(
    (
      await repository.saveIntent(workflowId, {
        department: "TEST_PRIVATE_DB_TWO",
        slot,
        reason: null,
      })
    ).status,
  ).toBe("PENDING");
  await repository.markIntentSynced(first.intent.intentRef, 1, new Date());
  const second = await repository.saveIntent(workflowId, {
    department: "TEST_PRIVATE_DB_TWO",
    slot,
    reason: null,
  });
  if (!("intent" in second)) throw new Error("Intent missing");
  expect(second.intent.intentRef).toBe(first.intent.intentRef);
  expect(second.intent.version).toBe(2);
  expect(
    (await repository.findIntent(first.intent.intentRef, 1))!.department,
  ).toBe("TEST_PRIVATE_DB_ONE");
  await repository.markIntentSynced(second.intent.intentRef, 2, new Date());
  const issued = {
    receiptRef: randomUUID(),
    serviceSubjectRef: randomUUID(),
    workflowId,
    operation: "book_appointment",
    result: "VERIFIED" as const,
  };
  await repository.recordReceipt(issued);
  const prepared = {
    idempotencyKey: randomUUID(),
    receiptRef: issued.receiptRef,
    serviceSubjectRef: issued.serviceSubjectRef,
    workflowId,
    slot,
    intentRef: second.intent.intentRef,
    intentVersion: 2,
    expiresAt: new Date(Date.now() + 60_000),
    now: () => new Date(),
  };
  await expect(
    repository.book({ ...prepared, intentVersion: 1 }),
  ).rejects.toThrow("Hospital storage operation failed");
  expect((await repository.book(prepared)).status).toBe("SUCCEEDED");
  expect(
    (await repository.findIntent(second.intent.intentRef, 2))!.lockedAt,
  ).not.toBeNull();
  expect(
    (
      await repository.saveIntent(workflowId, {
        department: "TEST_PRIVATE_DB_THREE",
        slot,
        reason: null,
      })
    ).status,
  ).toBe("CONFLICT");
});

test("AGENT-08: a failed SQL booking stays replayable and permits a new version", async () => {
  const slot = freshSlots(1)[0]!,
    replacement = freshSlots(1)[0]!;
  const first = await receipt(),
    second = await receipt();
  const firstInput = await input(first, slot);
  const failedInput = await input(second, slot);
  expect((await repository.book(firstInput)).status).toBe("SUCCEEDED");
  const failed = await repository.book(failedInput);
  expect(failed.status).toBe("FAILED");
  expect(
    (await repository.findIntent(
      failedInput.intentRef,
      failedInput.intentVersion,
    ))!.lockedAt,
  ).toBeNull();
  const changed = await repository.saveIntent(second.workflowId, {
    department: "TEST_PRIVATE_DB_NEW_SLOT",
    slot: replacement,
    reason: null,
  });
  expect(changed.status).toBe("SAVED");
  if (!("intent" in changed)) throw new Error("Intent missing");
  await repository.markIntentSynced(
    changed.intent.intentRef,
    changed.intent.version,
    new Date(),
  );
  expect(
    (
      await repository.book({
        ...failedInput,
        idempotencyKey: randomUUID(),
        slot: replacement,
        intentVersion: changed.intent.version,
      })
    ).status,
  ).toBe("SUCCEEDED");
  expect(await repository.book(failedInput)).toEqual(failed);
});

test("VC-12_U3_cross_device_state_binding_survives_a_new_app_instance", async () => {
  const h = await makeHarness();
  const first = buildHospitalApp({
    config: h.config,
    repository,
    challenges: h.challenges,
    now: () => now,
  });
  try {
    const challengeRef = randomUUID();
    const response = await first.inject({
      method: "POST",
      url: "/verifications/challenges",
      headers: h.bearer,
      payload: {
        challenge_ref: challengeRef,
        consent_request_id: randomUUID(),
        verification_request_id: randomUUID(),
        workflow_id: randomUUID(),
        operation: "book_appointment",
        policy_version: "1.0.0",
        required_claims: requiredClaims,
        cross_device: true,
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      state: string;
      nonce: string;
      request_uri: string;
    }>();
    await first.close();
    const restartedRepository = createPgRepository(pool);
    expect(
      (await restartedRepository.findBinding(challengeRef))!.stateSha256,
    ).toBe(sha256(body.state));
    const stored = await pool.query(
      "SELECT * FROM hospital_challenge_bindings WHERE challenge_ref = $1",
      [challengeRef],
    );
    expect(JSON.stringify(stored.rows)).not.toContain(body.state);
    const restarted = buildHospitalApp({
      config: h.config,
      repository: restartedRepository,
      challenges: h.challenges,
      now: () => now,
    });
    try {
      expect(
        (
          await restarted.inject({
            method: "GET",
            url: new URL(body.request_uri).pathname,
          })
        ).statusCode,
      ).toBe(404);
      for (const state of [undefined, "TEST_PRIVATE_WRONG_STATE"]) {
        const refused = await restarted.inject({
          method: "POST",
          url: "/verifications/presentations",
          payload: {
            challenge_ref: challengeRef,
            presentation: "not-a-presentation",
            ...(state ? { state } : {}),
          },
        });
        expect(refused.statusCode).toBe(422);
        expect(refused.json<{ error: { code: string } }>().error.code).toBe(
          "STATE_MISMATCH",
        );
        expect(h.challenges.isConsumed(body.nonce)).toBe(false);
      }
    } finally {
      await restarted.close();
    }
  } finally {
    await first.close();
    await h.app.close();
  }
});

test("H3-GUEST a database from before calendars migrates without losing a booking", async () => {
  const schema = `hospital_old_${randomBytes(12).toString("hex")}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  const old = new pg.Pool({
    connectionString: process.env.SVAGRANT_TEST_DATABASE_URL,
    options: `-c search_path=${schema}`,
  });
  try {
    await old.query(`CREATE TABLE hospital_receipts (
        receipt_ref uuid PRIMARY KEY, service_subject_ref uuid NOT NULL,
        workflow_id uuid NOT NULL, operation text NOT NULL,
        result text NOT NULL, issued_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE hospital_bookings (
        idempotency_key uuid PRIMARY KEY,
        receipt_ref uuid NOT NULL REFERENCES hospital_receipts(receipt_ref),
        service_subject_ref uuid NOT NULL, workflow_id uuid NOT NULL,
        slot text UNIQUE, status text NOT NULL, code text,
        service_result_ref uuid UNIQUE, created_at timestamptz NOT NULL DEFAULT now())`);
    const ref = randomUUID();
    await old.query(
      "INSERT INTO hospital_receipts VALUES ($1, $1, $1, 'book_appointment', 'VERIFIED')",
      [ref],
    );
    await old.query(
      "INSERT INTO hospital_bookings (idempotency_key, receipt_ref, service_subject_ref, workflow_id, slot, status) VALUES ($1, $1, $1, $1, 'kept', 'SUCCEEDED')",
      [ref],
    );
    const migrated = createPgRepository(old);
    await migrated.migrate();
    await migrated.migrate();
    expect(await migrated.availableSlots(["kept", "free"])).toEqual(["free"]);
    expect(await migrated.availableSlots(["kept"], randomUUID())).toEqual([
      "kept",
    ]);
    expect((await old.query("SELECT 1 FROM hospital_bookings")).rowCount).toBe(
      1,
    );
  } finally {
    await old.end();
  }
});

test("H4-STAFF one open ticket per code, and the desk reads one calendar", async () => {
  const calendar = randomUUID();
  const binding = (ticket: string) => ({
    challengeRef: randomUUID(),
    nonceSha256: sha256(randomUUID()),
    consentRequestId: randomUUID(),
    verificationRequestId: randomUUID(),
    workflowId: randomUUID(),
    operation: "book_appointment",
    policyVersion: "1.0.0",
    requiredClaims,
    verificationMethod: "assisted_manual" as const,
    ticket,
    ticketExpiresAt: new Date(Date.now() + 60_000),
  });
  const first = binding("T7T7");
  expect(await repository.saveBinding(first)).toBe(true);
  await expect(repository.saveBinding(binding("T7T7"))).rejects.toBeInstanceOf(
    TicketTakenError,
  );
  const saved = await repository.saveIntent(
    first.workflowId,
    { department: "general", slot: freshSlots(1)[0]!, reason: null },
    calendar,
  );
  if (!("intent" in saved)) throw new Error("Intent seed failed");
  await repository.markIntentSynced(saved.intent.intentRef, 1, new Date());
  expect(await repository.calendarOf(first.workflowId)).toBe(calendar);
  expect(await repository.visitFacts({ calendarRef: calendar })).toMatchObject([
    { ticket: "T7T7", decided: false, booked: false, refused: false },
  ]);
  expect((await repository.findByTicket("T7T7"))[0]).toMatchObject({
    workflowId: first.workflowId,
    consumed: false,
  });
  await repository.markBindingConsumed(first.challengeRef);
  expect(await repository.saveBinding(binding("T7T7"))).toBe(true);

  const empty = randomUUID();
  await repository.seedSamples(empty, sampleVisits(now));
  await repository.seedSamples(empty, sampleVisits(now));
  await repository.seedSamples(calendar, sampleVisits(now));
  const samples = await repository.samples(empty);
  expect(samples).toHaveLength(4);
  expect(await repository.samples(calendar)).toEqual([]);
  const waiting = samples.find((sample) => !sample.decided)!;
  expect(await repository.decideSample(waiting.visitId, true)).toBe(true);
  expect(await repository.decideSample(waiting.visitId, false)).toBe(false);
});

test("H4-STAFF staff accounts back off per source and keep only token hashes", async () => {
  const name = `desk-${randomUUID()}`;
  expect(await repository.createStaff(name, "hash")).toBe(true);
  expect(await repository.createStaff(name, "other")).toBe(false);
  const { id } = (await repository.findStaff(name))!;
  for (let i = 0; i < 3; i++) await repository.recordFailure(id, "s", now);
  expect(await repository.sourceAllowed(id, "s", now)).toBe(false);
  expect(await repository.sourceAllowed(id, "t", now)).toBe(true);
  await repository.clearSource(id, "s");
  expect(await repository.sourceAllowed(id, "s", now)).toBe(true);
  const tokenHash = sha256(randomUUID());
  await repository.saveStaffSession({
    tokenHash,
    name,
    calendarRef: randomUUID(),
    createdAt: now,
    lastSeenAt: now,
    revokedAt: null,
  });
  const later = new Date(now.getTime() + 1000);
  await repository.touchStaffSession(tokenHash, later);
  await repository.revokeStaffSession(tokenHash, later);
  expect(await repository.findStaffSession(tokenHash)).toMatchObject({
    lastSeenAt: later,
    revokedAt: later,
  });
});

// A synced form in one calendar, and what can happen to it after that.
async function visit(calendarRef: string, slot = freshSlots(1)[0]!) {
  const workflowId = randomUUID();
  const form = async (next: string) => {
    const saved = await repository.saveIntent(
      workflowId,
      { department: "general", slot: next, reason: null },
      calendarRef,
    );
    if (!("intent" in saved)) throw new Error("Intent seed failed");
    await repository.markIntentSynced(
      saved.intent.intentRef,
      saved.intent.version,
      new Date(),
    );
  };
  await form(slot);
  const receipt = async (
    result: IssuedReceipt["result"],
    extra: Partial<IssuedReceipt> = {},
    claims?: Record<string, unknown>,
  ) => {
    const issued: IssuedReceipt = {
      receiptRef: randomUUID(),
      serviceSubjectRef: randomUUID(),
      workflowId,
      operation: "book_appointment",
      result,
      ...extra,
    };
    await repository.recordReceipt(
      issued,
      claims && { serviceSubjectRef: issued.serviceSubjectRef, claims },
    );
    return issued;
  };
  const ticket = async (expiresAt: Date, consumed = false) => {
    const binding = {
      challengeRef: randomUUID(),
      nonceSha256: sha256(randomUUID()),
      consentRequestId: randomUUID(),
      verificationRequestId: randomUUID(),
      workflowId,
      operation: "book_appointment",
      policyVersion: "1.0.0",
      requiredClaims,
      verificationMethod: "assisted_manual" as const,
      ticket: randomBytes(6).toString("hex"),
      ticketExpiresAt: expiresAt,
    };
    await repository.saveBinding(binding);
    if (consumed) await repository.markBindingConsumed(binding.challengeRef);
    return binding.ticket;
  };
  const book = async (issued: IssuedReceipt) =>
    (await repository.book(await input(issued, slot))).status;
  const facts = async () =>
    (await repository.visitFacts({ calendarRef, workflowId }))[0]!;
  return { workflowId, slot, form, receipt, ticket, book, facts };
}
const inAnHour = () => new Date(Date.now() + 3600_000);

test("H4-STAFF visitFacts SQL: booked, refused, and a failure that a newer form replaced", async () => {
  const calendar = randomUUID();
  const slot = freshSlots(1)[0]!;
  const late = await visit(calendar, slot);
  const booked = await visit(calendar, slot);
  expect(await booked.facts()).toMatchObject({
    booked: false,
    refused: false,
    checkedWith: null,
  });
  expect(await booked.book(await booked.receipt("VERIFIED"))).toBe("SUCCEEDED");
  expect(await booked.facts()).toMatchObject({
    booked: true,
    refused: false,
    checkedWith: "DIGITAL_ID",
  });
  const issued = await late.receipt("VERIFIED");
  expect(await late.book(issued)).toBe("FAILED");
  expect(await late.facts()).toMatchObject({ booked: false, refused: true });
  const replacement = freshSlots(1)[0]!;
  await late.form(replacement);
  expect(await late.facts()).toMatchObject({
    slot: replacement,
    booked: false,
    refused: false,
  });
  expect((await repository.book(await input(issued, replacement))).status).toBe(
    "SUCCEEDED",
  );
  expect(await late.facts()).toMatchObject({ booked: true, refused: false });
});

test("H4-STAFF visitFacts SQL: rejected, asked again, checked by staff and a digital ID", async () => {
  const calendar = randomUUID();
  const rejected = await visit(calendar);
  await rejected.receipt("REJECTED");
  expect(await rejected.facts()).toMatchObject({
    refused: true,
    checkedWith: null,
    ticket: null,
    decided: false,
  });
  const again = await rejected.ticket(inAnHour());
  expect(await rejected.facts()).toMatchObject({
    refused: false,
    ticket: again,
    decided: false,
  });

  const checked = await visit(calendar);
  const answered = await checked.ticket(inAnHour(), true);
  await checked.receipt("VERIFIED", { verificationMethod: "assisted_manual" });
  expect(await checked.facts()).toMatchObject({
    ticket: answered,
    decided: true,
    booked: false,
    refused: false,
    checkedWith: "STAFF",
  });

  const digital = await visit(calendar);
  await digital.receipt(
    "VERIFIED",
    {},
    { full_name: "TEST_PRIVATE_DB_NAME", date_of_birth: "1964-05-12" },
  );
  expect(await digital.facts()).toMatchObject({
    checkedWith: "DIGITAL_ID",
    name: "TEST_PRIVATE_DB_NAME",
    dateOfBirth: "1964-05-12",
  });
});

test("H4-STAFF visitFacts SQL: the open ticket wins over an ended one, and calendars stay apart", async () => {
  const [mine, other] = [randomUUID(), randomUUID()];
  const first = await visit(mine);
  const second = await visit(other);
  await first.ticket(new Date(Date.now() + 7200_000), true);
  const sooner = inAnHour();
  const open = await first.ticket(sooner);
  expect(await first.facts()).toMatchObject({
    ticket: open,
    ticketExpiresAt: sooner,
    decided: false,
  });
  const listed = async (calendarRef: string) =>
    (await repository.visitFacts({ calendarRef })).map((row) => row.slot);
  expect(await listed(mine)).toEqual([first.slot]);
  expect(await listed(other)).toEqual([second.slot]);
  expect(
    await repository.visitFacts({
      calendarRef: mine,
      workflowId: second.workflowId,
    }),
  ).toEqual([]);
});

test("H4-STAFF migrate names the method of a receipt stored without one", async () => {
  const calendar = randomUUID();
  const old = await visit(calendar);
  await old.ticket(inAnHour(), true);
  const receipt = await old.receipt("VERIFIED");
  expect(await old.facts()).toMatchObject({ checkedWith: "DIGITAL_ID" });
  await repository.migrate();
  expect(await old.facts()).toMatchObject({ checkedWith: "STAFF" });
  const stored = await pool.query<{ method: string }>(
    "SELECT verification_method AS method FROM hospital_receipts WHERE receipt_ref = $1",
    [receipt.receiptRef],
  );
  expect(stored.rows).toEqual([{ method: "assisted_manual" }]);
});

test("AUTH cancel SQL: frees the time once, refuses a passed one, books nothing again", async () => {
  const calendar = randomUUID();
  const later = new Date(Date.now() + 86_400_000).toISOString();
  const mine = await visit(calendar, later);
  const other = await visit(calendar, later);
  const issued = await mine.receipt("VERIFIED");
  expect(await mine.book(issued)).toBe("SUCCEEDED");
  const cancel = (workflowId: string, at = new Date()) =>
    repository.cancelVisit(workflowId, () => at);
  const free = () => repository.availableSlots([later], calendar);

  expect(await cancel(randomUUID())).toBe("NOT_FOUND");
  expect(await cancel(other.workflowId)).toBe("NOT_FOUND");
  expect(await cancel(mine.workflowId, new Date(later))).toBe("PASSED");
  expect(await free()).toEqual([]);
  expect(await cancel(mine.workflowId)).toBe("CANCELLED");
  expect(await free()).toEqual([later]);
  expect(await mine.facts()).toMatchObject({
    cancelled: true,
    booked: false,
    refused: false,
  });
  expect(await mine.book(issued)).toBe("FAILED");
  expect(await other.book(await other.receipt("VERIFIED"))).toBe("SUCCEEDED");
  // A repeat, also after the time, leaves the new booking alone.
  expect(await cancel(mine.workflowId, new Date(later))).toBe("CANCELLED");
  expect(await free()).toEqual([]);
  expect(await other.facts()).toMatchObject({
    cancelled: false,
    booked: true,
  });
});
