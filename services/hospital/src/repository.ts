import { randomUUID } from "node:crypto";

import type { Pool, QueryResultRow } from "pg";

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
}
export interface IssuedReceipt {
  receiptRef: string;
  serviceSubjectRef: string;
  workflowId: string;
  operation: string;
  result: "VERIFIED" | "REJECTED";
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
export interface Repository {
  migrate(): Promise<void>;
  // Stores the binding, replacing an unconsumed one for the same ref. Returns false when the ref was already consumed.
  saveBinding(binding: ChallengeBinding): Promise<boolean>;
  markBindingConsumed(challengeRef: string): Promise<void>;
  findBinding(challengeRef: string): Promise<ChallengeBinding | undefined>;
  recordReceipt(receipt: IssuedReceipt, patient?: PatientRecord): Promise<void>;
  findReceipt(receiptRef: string): Promise<IssuedReceipt | undefined>;
  book(input: BookingInput): Promise<OperationRecord>;
  findOperation(
    idempotencyKey: string,
    workflowId?: string,
  ): Promise<BookingRecord | undefined>;
  saveInput(binding: InputBinding): Promise<void>;
  findInput(hash: string): Promise<InputBinding | undefined>;
  availableSlots(slots: string[]): Promise<string[]>;
  latestIntent(
    workflowId: string,
    syncedOnly?: boolean,
  ): Promise<PrivateIntent | undefined>;
  findIntent(ref: string, version: number): Promise<PrivateIntent | undefined>;
  saveIntent(workflowId: string, fields: IntentFields): Promise<IntentWrite>;
  markIntentSynced(ref: string, version: number, now: Date): Promise<void>;
}

const bindingColumns = `challenge_ref AS "challengeRef", nonce_sha256 AS "nonceSha256", consent_request_id AS "consentRequestId", verification_request_id AS "verificationRequestId", workflow_id AS "workflowId", operation, policy_version AS "policyVersion", required_claims AS "requiredClaims", verification_method AS "verificationMethod", state_sha256 AS "stateSha256"`;
const receiptColumns = `receipt_ref AS "receiptRef", service_subject_ref AS "serviceSubjectRef", workflow_id AS "workflowId", operation, result`;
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
        slot text UNIQUE,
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
      )`);
    },
    async saveInput(binding) {
      await query(
        `INSERT INTO hospital_intent_inputs (input_hash, workflow_id, operation, expires_at) VALUES ($1, $2, $3, $4)`,
        [
          binding.inputHash,
          binding.workflowId,
          binding.operation,
          binding.expiresAt,
        ],
      );
    },
    async findInput(hash) {
      return (
        await query<InputBinding>(
          `SELECT input_hash AS "inputHash", workflow_id AS "workflowId", operation, expires_at AS "expiresAt" FROM hospital_intent_inputs WHERE input_hash = $1`,
          [hash],
        )
      ).rows[0];
    },
    async availableSlots(slots) {
      const taken = new Set(
        (
          await query<{ slot: string }>(
            `SELECT slot FROM hospital_bookings WHERE slot = ANY($1)`,
            [slots],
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
    async saveIntent(workflowId, fields) {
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
              "SELECT 1 FROM hospital_bookings WHERE slot = $1",
              [fields.slot],
            )
          ).rowCount
        ) {
          result = { status: "SLOT_UNAVAILABLE" };
        } else {
          const intent = (
            await client.query<PrivateIntent>(
              `INSERT INTO hospital_intents (intent_ref, version, workflow_id, department, slot, reason) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${intentColumns}`,
              [
                current?.intentRef ?? randomUUID(),
                (current?.version ?? 0) + 1,
                workflowId,
                fields.department,
                fields.slot,
                fields.reason,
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
      const result = await query(
        `INSERT INTO hospital_challenge_bindings (challenge_ref, nonce_sha256, consent_request_id,
          verification_request_id, workflow_id, operation, policy_version, required_claims, verification_method, state_sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (challenge_ref) DO UPDATE SET nonce_sha256 = EXCLUDED.nonce_sha256,
          consent_request_id = EXCLUDED.consent_request_id,
          verification_request_id = EXCLUDED.verification_request_id,
          workflow_id = EXCLUDED.workflow_id, operation = EXCLUDED.operation,
          policy_version = EXCLUDED.policy_version, required_claims = EXCLUDED.required_claims,
          verification_method = EXCLUDED.verification_method, state_sha256 = EXCLUDED.state_sha256
         WHERE hospital_challenge_bindings.consumed_at IS NULL
         RETURNING challenge_ref`,
        [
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
        ],
      );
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
        await query<
          Omit<ChallengeBinding, "stateSha256"> & { stateSha256: string | null }
        >(
          `SELECT ${bindingColumns} FROM hospital_challenge_bindings WHERE challenge_ref = $1`,
          [challengeRef],
        )
      ).rows[0];
      if (!row) return undefined;
      const { stateSha256, ...binding } = row;
      return stateSha256 === null ? binding : { ...binding, stateSha256 };
    },
    async recordReceipt(receipt, patient) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO hospital_receipts (receipt_ref, service_subject_ref, workflow_id, operation, result)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            receipt.receiptRef,
            receipt.serviceSubjectRef,
            receipt.workflowId,
            receipt.operation,
            receipt.result,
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
        const taken = new Set(
          (
            await client.query<{ slot: string }>(
              "SELECT slot FROM hospital_bookings WHERE slot = $1",
              [input.slot],
            )
          ).rows.map((row) => row.slot),
        );
        const slot = taken.has(input.slot) ? undefined : input.slot;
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
            workflow_id, slot, status, code, service_result_ref)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            input.idempotencyKey,
            input.receiptRef,
            input.serviceSubjectRef,
            input.workflowId,
            slot ?? null,
            record.status,
            record.code,
            record.serviceResultRef,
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
