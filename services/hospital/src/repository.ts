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
export interface BookingInput {
  idempotencyKey: string;
  receiptRef: string;
  serviceSubjectRef: string;
  workflowId: string;
  slots: string[];
}
export interface Repository {
  migrate(): Promise<void>;
  // Stores the binding, replacing an unconsumed one for the same ref. Returns false when the ref was already consumed.
  saveBinding(binding: ChallengeBinding): Promise<boolean>;
  markBindingConsumed(challengeRef: string): Promise<void>;
  findBinding(challengeRef: string): Promise<ChallengeBinding | undefined>;
  recordReceipt(receipt: IssuedReceipt, patient?: PatientRecord): Promise<void>;
  findReceipt(receiptRef: string): Promise<IssuedReceipt | undefined>;
  book(input: BookingInput): Promise<OperationRecord>;
  findOperation(idempotencyKey: string): Promise<OperationRecord | undefined>;
}

const bindingColumns = `challenge_ref AS "challengeRef", nonce_sha256 AS "nonceSha256", consent_request_id AS "consentRequestId", verification_request_id AS "verificationRequestId", workflow_id AS "workflowId", operation, policy_version AS "policyVersion", required_claims AS "requiredClaims", verification_method AS "verificationMethod"`;
const receiptColumns = `receipt_ref AS "receiptRef", service_subject_ref AS "serviceSubjectRef", workflow_id AS "workflowId", operation, result`;
const operationColumns = `idempotency_key AS "idempotencyKey", status, code, service_result_ref AS "serviceResultRef"`;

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
      )`);
    },
    async saveBinding(binding) {
      const result = await query(
        `INSERT INTO hospital_challenge_bindings (challenge_ref, nonce_sha256, consent_request_id,
          verification_request_id, workflow_id, operation, policy_version, required_claims, verification_method)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (challenge_ref) DO UPDATE SET nonce_sha256 = EXCLUDED.nonce_sha256,
          consent_request_id = EXCLUDED.consent_request_id,
          verification_request_id = EXCLUDED.verification_request_id,
          workflow_id = EXCLUDED.workflow_id, operation = EXCLUDED.operation,
          policy_version = EXCLUDED.policy_version, required_claims = EXCLUDED.required_claims,
          verification_method = EXCLUDED.verification_method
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
      return (
        await query<ChallengeBinding>(
          `SELECT ${bindingColumns} FROM hospital_challenge_bindings WHERE challenge_ref = $1`,
          [challengeRef],
        )
      ).rows[0];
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
      try {
        await client.query("BEGIN");
        // One transaction at a time decides slots; the unique keys are the backstop.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext('hospital_bookings'))",
        );
        const existing = (
          await client.query<OperationRecord>(
            `SELECT ${operationColumns} FROM hospital_bookings WHERE idempotency_key = $1`,
            [input.idempotencyKey],
          )
        ).rows[0];
        if (existing) {
          await client.query("COMMIT");
          return existing;
        }
        const taken = new Set(
          (
            await client.query<{ slot: string }>(
              "SELECT slot FROM hospital_bookings WHERE slot = ANY($1)",
              [input.slots],
            )
          ).rows.map((row) => row.slot),
        );
        const slot = input.slots.find((candidate) => !taken.has(candidate));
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
        await client.query("COMMIT");
        return record;
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Hospital storage operation failed");
      } finally {
        client.release();
      }
    },
    async findOperation(idempotencyKey) {
      return (
        await query<OperationRecord>(
          `SELECT ${operationColumns} FROM hospital_bookings WHERE idempotency_key = $1`,
          [idempotencyKey],
        )
      ).rows[0];
    },
  };
}
