import { randomUUID } from "node:crypto";

import type { Pool, QueryResultRow } from "pg";

import {
  createPgDeskRepository,
  deskSchema,
  type DeskRepository,
  type VisitFacts,
} from "./desk-repository.js";
import { sharedCalendar } from "./visits.js";

export interface ChallengeBinding {
  challengeRef: string;
  nonceSha256: string;
  consentRequestId: string;
  verificationRequestId: string;
  workflowId: string;
  operation: string;
  policyVersion: string;
  requiredClaims: string[];
  // Absent means the credential method.
  verificationMethod?: "sd_jwt_demo" | "assisted_manual";
  stateSha256?: string;
  // Assisted requests only: the code the person reads out at the desk.
  ticket?: string;
  ticketExpiresAt?: Date;
}
export class TicketTakenError extends Error {
  constructor() {
    super("Hospital ticket is in use");
  }
}
export interface IssuedReceipt {
  receiptRef: string;
  serviceSubjectRef: string;
  workflowId: string;
  operation: string;
  result: "VERIFIED" | "REJECTED";
  // Absent means the credential method.
  verificationMethod?: "assisted_manual";
}
export interface PatientRecord {
  serviceSubjectRef: string;
  claims: Record<string, unknown>;
}
export interface OperationRecord {
  idempotencyKey: string;
  status: "SUCCEEDED" | "FAILED";
  code: string | null;
  serviceResultRef: string | null;
}
export interface BookingRecord extends OperationRecord {
  receiptRef: string;
  serviceSubjectRef: string;
}
export type CancelOutcome = "CANCELLED" | "PASSED" | "NOT_FOUND";
export class ReplayConflictError extends Error {
  constructor() {
    super("Hospital replay conflicts with stored booking");
  }
}
export interface BookingInput {
  idempotencyKey: string;
  receiptRef: string;
  serviceSubjectRef: string;
  workflowId: string;
  slot: string;
  intentRef: string;
  intentVersion: number;
  // The authorization's expiry and the service clock, read inside the booking lock.
  expiresAt: Date;
  now: () => Date;
}
export class ExpiredAuthorizationError extends Error {
  constructor() {
    super("Hospital authorization expired before storage");
  }
}
export class InvalidIntentError extends Error {
  constructor() {
    super("Hospital storage operation failed");
  }
}
export interface InputBinding {
  inputHash: string;
  workflowId: string;
  operation: string;
  expiresAt: Date;
  // Absent means the shared calendar and a token that may write.
  calendarRef?: string;
  mode?: "write" | "read";
}
export interface IntentFields {
  department: string;
  slot: string;
  reason: string | null;
}
export interface PrivateIntent extends IntentFields {
  intentRef: string;
  version: number;
  workflowId: string;
  syncedAt: Date | null;
  lockedAt: Date | null;
}
export type IntentWrite =
  | { status: "SAVED"; intent: PrivateIntent }
  | { status: "PENDING"; intent: PrivateIntent }
  | { status: "CONFLICT" }
  | { status: "SLOT_UNAVAILABLE" };
export interface Repository extends DeskRepository {
  migrate(): Promise<void>;
  findByTicket(
    ticket: string,
  ): Promise<(ChallengeBinding & { consumed: boolean })[]>;
  calendarOf(workflowId: string): Promise<string>;
  // One row for each workflow with a synced private form.
  visitFacts(filter: {
    calendarRef?: string;
    workflowId?: string;
  }): Promise<VisitFacts[]>;
  // Stores the binding, replacing an unconsumed one for the same ref. Returns false when the ref was already consumed.
  // Throws TicketTakenError when another open request holds the ticket.
  saveBinding(binding: ChallengeBinding): Promise<boolean>;
  markBindingConsumed(challengeRef: string): Promise<void>;
  findBinding(challengeRef: string): Promise<ChallengeBinding | undefined>;
  recordReceipt(receipt: IssuedReceipt, patient?: PatientRecord): Promise<void>;
  findReceipt(receiptRef: string): Promise<IssuedReceipt | undefined>;
  book(input: BookingInput): Promise<OperationRecord>;
  // Frees the time of the workflow's booking. Repeating it changes nothing.
  cancelVisit(workflowId: string, now: () => Date): Promise<CancelOutcome>;
  findOperation(
    idempotencyKey: string,
    workflowId?: string,
  ): Promise<BookingRecord | undefined>;
  saveInput(binding: InputBinding): Promise<void>;
  findInput(hash: string): Promise<InputBinding | undefined>;
  availableSlots(slots: string[], calendarRef?: string): Promise<string[]>;
  latestIntent(
    workflowId: string,
    syncedOnly?: boolean,
  ): Promise<PrivateIntent | undefined>;
  findIntent(ref: string, version: number): Promise<PrivateIntent | undefined>;
  saveIntent(
    workflowId: string,
    fields: IntentFields,
    calendarRef?: string,
  ): Promise<IntentWrite>;
  markIntentSynced(ref: string, version: number, now: Date): Promise<void>;
}

const bindingColumns = `challenge_ref AS "challengeRef", nonce_sha256 AS "nonceSha256", consent_request_id AS "consentRequestId", verification_request_id AS "verificationRequestId", workflow_id AS "workflowId", operation, policy_version AS "policyVersion", required_claims AS "requiredClaims", verification_method AS "verificationMethod", state_sha256 AS "stateSha256", ticket, ticket_expires_at AS "ticketExpiresAt"`;
const receiptColumns = `receipt_ref AS "receiptRef", service_subject_ref AS "serviceSubjectRef", workflow_id AS "workflowId", operation, result`;

type BindingRow = Omit<
  ChallengeBinding,
  "stateSha256" | "ticket" | "ticketExpiresAt"
> & {
  stateSha256: string | null;
  ticket: string | null;
  ticketExpiresAt: Date | null;
};
// Database nulls become absent fields.
function bindingFrom(row: BindingRow): ChallengeBinding {
  const { stateSha256, ticket, ticketExpiresAt, ...binding } = row;
  return {
    ...binding,
    ...(stateSha256 === null ? {} : { stateSha256 }),
    ...(ticket === null ? {} : { ticket }),
    ...(ticketExpiresAt === null ? {} : { ticketExpiresAt }),
  };
}
const operationColumns = `idempotency_key AS "idempotencyKey", status, code, service_result_ref AS "serviceResultRef"`;
const bookingColumns = `${operationColumns}, receipt_ref AS "receiptRef", service_subject_ref AS "serviceSubjectRef"`;
const intentColumns = `intent_ref AS "intentRef", version, workflow_id AS "workflowId", department, slot, reason, synced_at AS "syncedAt", locked_at AS "lockedAt"`;

export function createPgRepository(pool: Pool): Repository {
  async function query<T extends QueryResultRow>(
    sql: string,
    values: unknown[] = [],
  ) {
    try {
      return await pool.query<T>(sql, values);
    } catch {
      throw new Error("Hospital storage operation failed");
    }
  }
  return {
    ...createPgDeskRepository(pool),
    async findByTicket(ticket) {
      return (
        await query<BindingRow & { consumed: boolean }>(
          `SELECT ${bindingColumns}, consumed_at IS NOT NULL AS consumed FROM hospital_challenge_bindings WHERE ticket = $1 ORDER BY created_at DESC`,
          [ticket],
        )
      ).rows.map(({ consumed, ...row }) => ({ ...bindingFrom(row), consumed }));
    },
    async calendarOf(workflowId) {
      return (
        (
          await query<{ calendarRef: string }>(
            `SELECT calendar_ref AS "calendarRef" FROM (
               SELECT calendar_ref, 0 AS rank, version AS age FROM hospital_intents WHERE workflow_id = $1
               UNION ALL
               SELECT calendar_ref, 1, 0 FROM hospital_intent_inputs WHERE workflow_id = $1
             ) found ORDER BY rank, age DESC LIMIT 1`,
            [workflowId],
          )
        ).rows[0]?.calendarRef ?? sharedCalendar
      );
    },
    async visitFacts({ calendarRef, workflowId }) {
      return (
        await query<VisitFacts>(
          `SELECT DISTINCT ON (i.workflow_id) i.intent_ref AS "visitId", i.department, i.slot, i.reason,
             b.ticket, b.ticket_expires_at AS "ticketExpiresAt", b.consumed_at IS NOT NULL AS decided,
             o.booked, o.cancelled, (NOT o.booked AND NOT o.cancelled AND (o.failed OR (coalesce(r.result = 'REJECTED', false)
               AND NOT (b.ticket IS NOT NULL AND b.consumed_at IS NULL)))) AS refused,
             CASE WHEN r.result IS NULL THEN NULL
               WHEN r.verification_method = 'assisted_manual' THEN 'STAFF'
               WHEN r.result = 'VERIFIED' THEN 'DIGITAL_ID' END AS "checkedWith",
             p.claims->>'full_name' AS name, p.claims->>'date_of_birth' AS "dateOfBirth"
           FROM hospital_intents i
           CROSS JOIN LATERAL (
             -- A failure counts only while no newer form has replaced it.
             SELECT coalesce(bool_or(status = 'SUCCEEDED' AND cancelled_at IS NULL), false) AS booked,
               coalesce(bool_or(cancelled_at IS NOT NULL), false) AS cancelled,
               coalesce((array_agg(status = 'FAILED' AND created_at >= i.synced_at
                 ORDER BY created_at DESC))[1], false) AS failed
             FROM hospital_bookings WHERE workflow_id = i.workflow_id
           ) o
           LEFT JOIN LATERAL (
             SELECT ticket, ticket_expires_at, consumed_at FROM hospital_challenge_bindings
             WHERE workflow_id = i.workflow_id AND ticket IS NOT NULL
             ORDER BY (consumed_at IS NULL) DESC, ticket_expires_at DESC LIMIT 1
           ) b ON true
           LEFT JOIN LATERAL (
             SELECT result, verification_method, service_subject_ref FROM hospital_receipts
             WHERE workflow_id = i.workflow_id ORDER BY (result = 'VERIFIED') DESC, issued_at DESC LIMIT 1
           ) r ON true
           LEFT JOIN hospital_patients p ON p.service_subject_ref = r.service_subject_ref
           WHERE i.synced_at IS NOT NULL AND ($1::uuid IS NULL OR i.calendar_ref = $1)
             AND ($2::uuid IS NULL OR i.workflow_id = $2)
           ORDER BY i.workflow_id, i.version DESC`,
          [calendarRef ?? null, workflowId ?? null],
        )
      ).rows;
    },
    async migrate() {
      await query(`CREATE TABLE IF NOT EXISTS hospital_challenge_bindings (
        challenge_ref uuid PRIMARY KEY,
        nonce_sha256 varchar(64) NOT NULL CHECK (nonce_sha256 ~ '^[0-9a-f]{64}$'),
        consent_request_id uuid NOT NULL, verification_request_id uuid NOT NULL,
        workflow_id uuid NOT NULL, operation text NOT NULL,
        policy_version text NOT NULL, required_claims text[] NOT NULL,
        consumed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE hospital_challenge_bindings ADD COLUMN IF NOT EXISTS verification_method text
        NOT NULL DEFAULT 'sd_jwt_demo' CHECK (verification_method IN ('sd_jwt_demo', 'assisted_manual'));
      ALTER TABLE hospital_challenge_bindings ADD COLUMN IF NOT EXISTS state_sha256 varchar(64)
        CHECK (state_sha256 ~ '^[0-9a-f]{64}$');
      CREATE TABLE IF NOT EXISTS hospital_receipts (
        receipt_ref uuid PRIMARY KEY, service_subject_ref uuid NOT NULL,
        workflow_id uuid NOT NULL, operation text NOT NULL,
        result text NOT NULL CHECK (result IN ('VERIFIED', 'REJECTED')),
        issued_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS hospital_patients (
        service_subject_ref uuid PRIMARY KEY, claims jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS hospital_bookings (
        idempotency_key uuid PRIMARY KEY,
        receipt_ref uuid NOT NULL REFERENCES hospital_receipts(receipt_ref),
        service_subject_ref uuid NOT NULL, workflow_id uuid NOT NULL,
        slot text,
        status text NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED')),
        code text, service_result_ref uuid UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS hospital_intent_inputs (
        input_hash varchar(64) PRIMARY KEY CHECK (input_hash ~ '^[0-9a-f]{64}$'),
        workflow_id uuid NOT NULL, operation text NOT NULL,
        expires_at timestamptz NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hospital_intents (
        intent_ref uuid NOT NULL, version integer NOT NULL CHECK (version > 0),
        workflow_id uuid NOT NULL, department text NOT NULL,
        slot text NOT NULL, reason text, synced_at timestamptz, locked_at timestamptz,
        PRIMARY KEY (intent_ref, version), UNIQUE(workflow_id, version)
      );
      ALTER TABLE hospital_challenge_bindings ADD COLUMN IF NOT EXISTS ticket text;
      ALTER TABLE hospital_challenge_bindings ADD COLUMN IF NOT EXISTS ticket_expires_at timestamptz;
      CREATE UNIQUE INDEX IF NOT EXISTS hospital_open_ticket ON hospital_challenge_bindings (ticket)
        WHERE consumed_at IS NULL;
      ALTER TABLE hospital_receipts ADD COLUMN IF NOT EXISTS verification_method text;
      -- Older receipts: the method of the request answered last before them.
      UPDATE hospital_receipts r SET verification_method = (
        SELECT b.verification_method FROM hospital_challenge_bindings b
        WHERE b.workflow_id = r.workflow_id AND b.operation = r.operation
          AND b.consumed_at <= r.issued_at
        ORDER BY b.consumed_at DESC LIMIT 1
      ) WHERE r.verification_method IS NULL;
      ALTER TABLE hospital_bookings ADD COLUMN IF NOT EXISTS calendar_ref uuid
        NOT NULL DEFAULT '${sharedCalendar}';
      ALTER TABLE hospital_bookings ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
      CREATE UNIQUE INDEX IF NOT EXISTS hospital_bookings_calendar_slot
        ON hospital_bookings (calendar_ref, slot);
      ALTER TABLE hospital_bookings DROP CONSTRAINT IF EXISTS hospital_bookings_slot_key;
      ALTER TABLE hospital_intents ADD COLUMN IF NOT EXISTS calendar_ref uuid
        NOT NULL DEFAULT '${sharedCalendar}';
      ALTER TABLE hospital_intent_inputs ADD COLUMN IF NOT EXISTS calendar_ref uuid
        NOT NULL DEFAULT '${sharedCalendar}';
      ALTER TABLE hospital_intent_inputs ADD COLUMN IF NOT EXISTS mode text
        NOT NULL DEFAULT 'write' CHECK (mode IN ('write', 'read'));
      ${deskSchema}`);
    },
    async saveInput(binding) {
      await query(
        `INSERT INTO hospital_intent_inputs (input_hash, workflow_id, operation, expires_at, calendar_ref, mode) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          binding.inputHash,
          binding.workflowId,
          binding.operation,
          binding.expiresAt,
          binding.calendarRef ?? sharedCalendar,
          binding.mode ?? "write",
        ],
      );
    },
    async findInput(hash) {
      return (
        await query<InputBinding>(
          `SELECT input_hash AS "inputHash", workflow_id AS "workflowId", operation, expires_at AS "expiresAt", calendar_ref AS "calendarRef", mode FROM hospital_intent_inputs WHERE input_hash = $1`,
          [hash],
        )
      ).rows[0];
    },
    async availableSlots(slots, calendarRef = sharedCalendar) {
      const taken = new Set(
        (
          await query<{ slot: string }>(
            `SELECT slot FROM hospital_bookings WHERE slot = ANY($1) AND calendar_ref = $2`,
            [slots, calendarRef],
          )
        ).rows.map((row) => row.slot),
      );
      return slots.filter((slot) => !taken.has(slot));
    },
    async latestIntent(workflowId, syncedOnly = true) {
      return (
        await query<PrivateIntent>(
          `SELECT ${intentColumns} FROM hospital_intents WHERE workflow_id = $1 ${syncedOnly ? "AND synced_at IS NOT NULL" : ""} ORDER BY version DESC LIMIT 1`,
          [workflowId],
        )
      ).rows[0];
    },
    async findIntent(ref, version) {
      return (
        await query<PrivateIntent>(
          `SELECT ${intentColumns} FROM hospital_intents WHERE intent_ref = $1 AND version = $2`,
          [ref, version],
        )
      ).rows[0];
    },
    async saveIntent(workflowId, fields, calendarRef = sharedCalendar) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "hospital-intents:" + workflowId,
        ]);
        const current = (
          await client.query<PrivateIntent>(
            `SELECT ${intentColumns} FROM hospital_intents WHERE workflow_id = $1 ORDER BY version DESC LIMIT 1`,
            [workflowId],
          )
        ).rows[0];
        let result: IntentWrite;
        if (current && !current.syncedAt) {
          result = { status: "PENDING", intent: current };
        } else if (
          current &&
          current.department === fields.department &&
          current.slot === fields.slot &&
          current.reason === fields.reason
        ) {
          result = { status: "SAVED", intent: current };
        } else if (
          current?.lockedAt ||
          (
            await client.query(
              "SELECT 1 FROM hospital_bookings WHERE workflow_id = $1 AND status = 'SUCCEEDED'",
              [workflowId],
            )
          ).rowCount
        ) {
          result = { status: "CONFLICT" };
        } else if (
          (
            await client.query(
              "SELECT 1 FROM hospital_bookings WHERE slot = $1 AND calendar_ref = $2",
              [fields.slot, calendarRef],
            )
          ).rowCount
        ) {
          result = { status: "SLOT_UNAVAILABLE" };
        } else {
          const intent = (
            await client.query<PrivateIntent>(
              `INSERT INTO hospital_intents (intent_ref, version, workflow_id, department, slot, reason, calendar_ref) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${intentColumns}`,
              [
                current?.intentRef ?? randomUUID(),
                (current?.version ?? 0) + 1,
                workflowId,
                fields.department,
                fields.slot,
                fields.reason,
                calendarRef,
              ],
            )
          ).rows[0]!;
          result = { status: "SAVED", intent };
        }
        await client.query("COMMIT");
        return result;
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Hospital storage operation failed");
      } finally {
        client.release();
      }
    },
    async markIntentSynced(ref, version, now) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const row = (
          await client.query<PrivateIntent>(
            `SELECT ${intentColumns} FROM hospital_intents WHERE intent_ref = $1 AND version = $2`,
            [ref, version],
          )
        ).rows[0];
        if (!row) throw new Error("Hospital storage operation failed");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "hospital-intents:" + row.workflowId,
        ]);
        const result = await client.query(
          `UPDATE hospital_intents SET synced_at = COALESCE(synced_at, $3) WHERE intent_ref = $1 AND version = $2 AND (synced_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM hospital_bookings WHERE workflow_id = $4 AND status = 'SUCCEEDED')) RETURNING intent_ref`,
          [ref, version, now, row.workflowId],
        );
        if (result.rowCount !== 1)
          throw new Error("Hospital storage operation failed");
        await client.query("COMMIT");
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Hospital storage operation failed");
      } finally {
        client.release();
      }
    },
    async saveBinding(binding) {
      const sql = `INSERT INTO hospital_challenge_bindings (challenge_ref, nonce_sha256, consent_request_id,
          verification_request_id, workflow_id, operation, policy_version, required_claims, verification_method, state_sha256, ticket, ticket_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (challenge_ref) DO UPDATE SET nonce_sha256 = EXCLUDED.nonce_sha256,
          consent_request_id = EXCLUDED.consent_request_id,
          verification_request_id = EXCLUDED.verification_request_id,
          workflow_id = EXCLUDED.workflow_id, operation = EXCLUDED.operation,
          policy_version = EXCLUDED.policy_version, required_claims = EXCLUDED.required_claims,
          verification_method = EXCLUDED.verification_method, state_sha256 = EXCLUDED.state_sha256,
          ticket = EXCLUDED.ticket, ticket_expires_at = EXCLUDED.ticket_expires_at
         WHERE hospital_challenge_bindings.consumed_at IS NULL
         RETURNING challenge_ref`;
      const values = [
        binding.challengeRef,
        binding.nonceSha256,
        binding.consentRequestId,
        binding.verificationRequestId,
        binding.workflowId,
        binding.operation,
        binding.policyVersion,
        binding.requiredClaims,
        binding.verificationMethod ?? "sd_jwt_demo",
        binding.stateSha256 ?? null,
        binding.ticket ?? null,
        binding.ticketExpiresAt ?? null,
      ];
      const result = await pool
        .query(sql, values)
        .catch((error: { constraint?: unknown }) => {
          // The driver's own text is never passed on.
          if (error.constraint === "hospital_open_ticket")
            throw new TicketTakenError();
          throw new Error("Hospital storage operation failed");
        });
      return result.rowCount === 1;
    },
    async markBindingConsumed(challengeRef) {
      await query(
        "UPDATE hospital_challenge_bindings SET consumed_at = now() WHERE challenge_ref = $1 AND consumed_at IS NULL",
        [challengeRef],
      );
    },
    async findBinding(challengeRef) {
      const row = (
        await query<BindingRow>(
          `SELECT ${bindingColumns} FROM hospital_challenge_bindings WHERE challenge_ref = $1`,
          [challengeRef],
        )
      ).rows[0];
      return row ? bindingFrom(row) : undefined;
    },
    async recordReceipt(receipt, patient) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO hospital_receipts (receipt_ref, service_subject_ref, workflow_id, operation, result, verification_method)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            receipt.receiptRef,
            receipt.serviceSubjectRef,
            receipt.workflowId,
            receipt.operation,
            receipt.result,
            receipt.verificationMethod ?? null,
          ],
        );
        if (patient)
          await client.query(
            `INSERT INTO hospital_patients (service_subject_ref, claims) VALUES ($1, $2)
             ON CONFLICT (service_subject_ref) DO UPDATE SET claims = EXCLUDED.claims, updated_at = now()`,
            [patient.serviceSubjectRef, JSON.stringify(patient.claims)],
          );
        await client.query("COMMIT");
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Hospital storage operation failed");
      } finally {
        client.release();
      }
    },
    async findReceipt(receiptRef) {
      return (
        await query<IssuedReceipt>(
          `SELECT ${receiptColumns} FROM hospital_receipts WHERE receipt_ref = $1`,
          [receiptRef],
        )
      ).rows[0];
    },
    async book(input) {
      const client = await pool.connect();
      let invalidIntent = false;
      let replayConflict = false;
      let expired = false;
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "hospital-intents:" + input.workflowId,
        ]);
        // One transaction at a time decides slots; the unique keys are the backstop.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext('hospital_bookings'))",
        );
        const existing = (
          await client.query<BookingRecord>(
            `SELECT ${bookingColumns} FROM hospital_bookings WHERE idempotency_key = $1 AND workflow_id = $2`,
            [input.idempotencyKey, input.workflowId],
          )
        ).rows[0];
        if (existing) {
          if (
            existing.receiptRef !== input.receiptRef ||
            existing.serviceSubjectRef !== input.serviceSubjectRef
          ) {
            replayConflict = true;
            throw new ReplayConflictError();
          }
          await client.query("COMMIT");
          return {
            idempotencyKey: existing.idempotencyKey,
            status: existing.status,
            code: existing.code,
            serviceResultRef: existing.serviceResultRef,
          };
        }
        // ADR-047: after NOT_RECORDED may have been acted on, nothing commits.
        if (input.now() >= input.expiresAt) {
          expired = true;
          throw new ExpiredAuthorizationError();
        }
        const intent = (
          await client.query<PrivateIntent>(
            `SELECT ${intentColumns} FROM hospital_intents WHERE workflow_id = $1 AND synced_at IS NOT NULL ORDER BY version DESC LIMIT 1`,
            [input.workflowId],
          )
        ).rows[0];
        if (
          !intent ||
          intent.intentRef !== input.intentRef ||
          intent.version !== input.intentVersion ||
          intent.slot !== input.slot
        ) {
          invalidIntent = true;
          throw new InvalidIntentError();
        }
        const calendarRef = (
          await client.query<{ calendarRef: string }>(
            `SELECT calendar_ref AS "calendarRef" FROM hospital_intents WHERE intent_ref = $1 AND version = $2`,
            [input.intentRef, input.intentVersion],
          )
        ).rows[0]!.calendarRef;
        const taken = new Set(
          (
            await client.query<{ slot: string }>(
              "SELECT slot FROM hospital_bookings WHERE slot = $1 AND calendar_ref = $2",
              [input.slot, calendarRef],
            )
          ).rows.map((row) => row.slot),
        );
        // A cancelled visit is over: its freed time is not for this workflow again.
        const ended = await client.query(
          "SELECT 1 FROM hospital_bookings WHERE workflow_id = $1 AND cancelled_at IS NOT NULL",
          [input.workflowId],
        );
        // A time that has passed since it was chosen is gone too.
        const slot =
          ended.rowCount ||
          taken.has(input.slot) ||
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
        await client.query(
          `INSERT INTO hospital_bookings (idempotency_key, receipt_ref, service_subject_ref,
            workflow_id, slot, status, code, service_result_ref, calendar_ref, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            input.idempotencyKey,
            input.receiptRef,
            input.serviceSubjectRef,
            input.workflowId,
            slot ?? null,
            record.status,
            record.code,
            record.serviceResultRef,
            calendarRef,
            // The clock that stamps synced_at: visitFacts compares the two.
            input.now(),
          ],
        );
        if (record.status === "SUCCEEDED")
          await client.query(
            "UPDATE hospital_intents SET locked_at = COALESCE(locked_at, now()) WHERE intent_ref = $1 AND version = $2",
            [input.intentRef, input.intentVersion],
          );
        await client.query("COMMIT");
        return record;
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        if (replayConflict) throw new ReplayConflictError();
        if (invalidIntent) throw new InvalidIntentError();
        if (expired) throw new ExpiredAuthorizationError();
        throw new Error("Hospital storage operation failed");
      } finally {
        client.release();
      }
    },
    async cancelVisit(workflowId, now) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // The locks of a booking, in its order.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "hospital-intents:" + workflowId,
        ]);
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext('hospital_bookings'))",
        );
        const found = (
          await client.query<{ slot: string | null; cancelled: boolean }>(
            "SELECT slot, cancelled_at IS NOT NULL AS cancelled FROM hospital_bookings WHERE workflow_id = $1 AND status = 'SUCCEEDED'",
            [workflowId],
          )
        ).rows;
        let outcome: CancelOutcome = "CANCELLED";
        if (!found.length) outcome = "NOT_FOUND";
        else if (!found.some((row) => row.cancelled)) {
          if (found.some((row) => Date.parse(row.slot!) <= now().getTime()))
            outcome = "PASSED";
          else
            // No slot, so the time is free for every other check as well.
            await client.query(
              "UPDATE hospital_bookings SET cancelled_at = $2, slot = NULL WHERE workflow_id = $1 AND status = 'SUCCEEDED'",
              [workflowId, now()],
            );
        }
        await client.query("COMMIT");
        return outcome;
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Hospital storage operation failed");
      } finally {
        client.release();
      }
    },
    async findOperation(idempotencyKey, workflowId) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // The booking lock: "no record" waits for a booking in progress.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext('hospital_bookings'))",
        );
        const found = await client.query<BookingRecord>(
          `SELECT ${bookingColumns} FROM hospital_bookings WHERE idempotency_key = $1 AND ($2::uuid IS NULL OR workflow_id = $2)`,
          [idempotencyKey, workflowId ?? null],
        );
        await client.query("COMMIT");
        return found.rows[0];
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Hospital storage operation failed");
      } finally {
        client.release();
      }
    },
  };
}
