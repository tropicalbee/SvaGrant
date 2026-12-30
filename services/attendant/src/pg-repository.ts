import { randomUUID } from "node:crypto";
import type { Pool, QueryResultRow } from "pg";
import { shortCode } from "../../../packages/service-kit/src/codes.js";
import {
  ExpiredAuthorizationError,
  type ChallengeBinding,
  type IssuedReceipt,
  type OperationRecord,
  type Repository,
} from "./repository.js";

// PostgreSQL storage for the attendant. It holds exactly what the Repository
// contract names: references, never a claim value and never booking detail (PRIV-10).
const bindingColumns = `challenge_ref AS "challengeRef", nonce_sha256 AS "nonceSha256", consent_request_id AS "consentRequestId", verification_request_id AS "verificationRequestId", workflow_id AS "workflowId", operation, policy_version AS "policyVersion", required_claims AS "requiredClaims"`;
const receiptColumns = `receipt_ref AS "receiptRef", service_subject_ref AS "serviceSubjectRef", workflow_id AS "workflowId", operation, result`;
const operationColumns = `idempotency_key AS "idempotencyKey", status, code, service_result_ref AS "serviceResultRef", pass_code AS "passCode"`;

export function createPgRepository(pool: Pool): Repository {
  async function query<T extends QueryResultRow>(
    sql: string,
    values: unknown[] = [],
  ) {
    try {
      return await pool.query<T>(sql, values);
    } catch {
      throw new Error("Attendant storage operation failed");
    }
  }
  return {
    async migrate() {
      await query(`CREATE TABLE IF NOT EXISTS attendant_bindings (
        challenge_ref uuid PRIMARY KEY,
        nonce_sha256 varchar(64) NOT NULL CHECK (nonce_sha256 ~ '^[0-9a-f]{64}$'),
        consent_request_id uuid NOT NULL, verification_request_id uuid NOT NULL,
        workflow_id uuid NOT NULL, operation text NOT NULL,
        policy_version text NOT NULL, required_claims text[] NOT NULL,
        consumed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS attendant_receipts (
        receipt_ref uuid PRIMARY KEY, service_subject_ref uuid NOT NULL,
        workflow_id uuid NOT NULL, operation text NOT NULL,
        result text NOT NULL CHECK (result IN ('VERIFIED', 'REJECTED')),
        issued_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS attendant_links (
        workflow_id uuid PRIMARY KEY, appointment_ref uuid NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attendant_operations (
        idempotency_key uuid PRIMARY KEY,
        status text NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED')),
        code text, service_result_ref uuid UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS attendant_passes (
        pass_ref uuid PRIMARY KEY,
        idempotency_key uuid NOT NULL UNIQUE REFERENCES attendant_operations(idempotency_key),
        workflow_id uuid NOT NULL,
        receipt_ref uuid NOT NULL REFERENCES attendant_receipts(receipt_ref),
        service_subject_ref uuid NOT NULL, appointment_ref uuid NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE attendant_operations ADD COLUMN IF NOT EXISTS pass_code text;
      CREATE UNIQUE INDEX IF NOT EXISTS attendant_pass_code ON attendant_operations (pass_code);
      CREATE TABLE IF NOT EXISTS attendant_revocations (workflow_id uuid PRIMARY KEY)`);
    },
    async saveBinding(binding) {
      const result = await query(
        `INSERT INTO attendant_bindings (challenge_ref, nonce_sha256, consent_request_id,
          verification_request_id, workflow_id, operation, policy_version, required_claims)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (challenge_ref) DO UPDATE SET nonce_sha256 = EXCLUDED.nonce_sha256,
          consent_request_id = EXCLUDED.consent_request_id,
          verification_request_id = EXCLUDED.verification_request_id,
          workflow_id = EXCLUDED.workflow_id, operation = EXCLUDED.operation,
          policy_version = EXCLUDED.policy_version, required_claims = EXCLUDED.required_claims
         WHERE attendant_bindings.consumed_at IS NULL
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
        ],
      );
      return result.rowCount === 1;
    },
    async markBindingConsumed(challengeRef) {
      await query(
        "UPDATE attendant_bindings SET consumed_at = now() WHERE challenge_ref = $1 AND consumed_at IS NULL",
        [challengeRef],
      );
    },
    async findBinding(challengeRef) {
      return (
        await query<ChallengeBinding>(
          `SELECT ${bindingColumns} FROM attendant_bindings WHERE challenge_ref = $1`,
          [challengeRef],
        )
      ).rows[0];
    },
    async recordReceipt(receipt) {
      await query(
        `INSERT INTO attendant_receipts (receipt_ref, service_subject_ref, workflow_id, operation, result)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          receipt.receiptRef,
          receipt.serviceSubjectRef,
          receipt.workflowId,
          receipt.operation,
          receipt.result,
        ],
      );
    },
    async findReceipt(receiptRef) {
      return (
        await query<IssuedReceipt>(
          `SELECT ${receiptColumns} FROM attendant_receipts WHERE receipt_ref = $1`,
          [receiptRef],
        )
      ).rows[0];
    },
    async linkAppointment(workflowId, appointmentRef) {
      await query(
        `INSERT INTO attendant_links (workflow_id, appointment_ref) VALUES ($1, $2)
         ON CONFLICT (workflow_id) DO NOTHING`,
        [workflowId, appointmentRef],
      );
      const linked = await this.findAppointmentLink(workflowId);
      return linked === appointmentRef ? "LINKED" : "CONFLICT";
    },
    async findAppointmentLink(workflowId) {
      return (
        await query<{ appointmentRef: string }>(
          `SELECT appointment_ref AS "appointmentRef" FROM attendant_links WHERE workflow_id = $1`,
          [workflowId],
        )
      ).rows[0]?.appointmentRef;
    },
    async revoke(workflowId) {
      // The lock of a pass in progress: it is stored before this, or sees this.
      await query(
        `WITH locked AS (SELECT pg_advisory_xact_lock(hashtext($2)))
         INSERT INTO attendant_revocations (workflow_id) SELECT $1::uuid FROM locked
         ON CONFLICT DO NOTHING`,
        [workflowId, "attendant-workflow:" + workflowId],
      );
    },
    async issuePass(input) {
      const client = await pool.connect();
      let expired = false;
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "attendant-pass:" + input.idempotencyKey,
        ]);
        const existing = (
          await client.query<OperationRecord>(
            `SELECT ${operationColumns} FROM attendant_operations WHERE idempotency_key = $1`,
            [input.idempotencyKey],
          )
        ).rows[0];
        if (existing) {
          await client.query("COMMIT");
          return existing;
        }
        // ADR-047: after NOT_RECORDED may have been acted on, nothing commits.
        if (input.now() >= input.expiresAt) {
          expired = true;
          throw new ExpiredAuthorizationError();
        }
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "attendant-workflow:" + input.workflowId,
        ]);
        const revoked = (
          await client.query(
            "SELECT 1 FROM attendant_revocations WHERE workflow_id = $1",
            [input.workflowId],
          )
        ).rowCount;
        const appointmentRef = revoked ? undefined : input.appointmentRef;
        const passRef = randomUUID();
        let passCode: string | null = null;
        if (appointmentRef !== undefined) {
          await client.query(
            "SELECT pg_advisory_xact_lock(hashtext('attendant-codes'))",
          );
          do passCode = shortCode();
          while (
            (
              await client.query(
                "SELECT 1 FROM attendant_operations WHERE pass_code = $1",
                [passCode],
              )
            ).rowCount
          );
        }
        const record: OperationRecord =
          appointmentRef === undefined
            ? {
                idempotencyKey: input.idempotencyKey,
                status: "FAILED",
                code: "APPOINTMENT_NOT_LINKED",
                serviceResultRef: null,
              }
            : {
                idempotencyKey: input.idempotencyKey,
                status: "SUCCEEDED",
                code: null,
                serviceResultRef: passRef,
                passCode,
              };
        await client.query(
          `INSERT INTO attendant_operations (idempotency_key, status, code, service_result_ref, pass_code)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            record.idempotencyKey,
            record.status,
            record.code,
            record.serviceResultRef,
            passCode,
          ],
        );
        if (appointmentRef !== undefined)
          await client.query(
            `INSERT INTO attendant_passes (pass_ref, idempotency_key, workflow_id, receipt_ref,
              service_subject_ref, appointment_ref) VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              passRef,
              input.idempotencyKey,
              input.workflowId,
              input.receiptRef,
              input.serviceSubjectRef,
              appointmentRef,
            ],
          );
        await client.query("COMMIT");
        return record;
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        if (expired) throw new ExpiredAuthorizationError();
        throw new Error("Attendant storage operation failed");
      } finally {
        client.release();
      }
    },
    async passIsLive(passCode, issuedAfter) {
      return (
        (
          await query(
            `SELECT 1 FROM attendant_operations o
             JOIN attendant_passes p ON p.idempotency_key = o.idempotency_key
             WHERE o.pass_code = $1 AND o.created_at > $2 AND NOT EXISTS (
               SELECT 1 FROM attendant_revocations r WHERE r.workflow_id = p.workflow_id)`,
            [passCode, issuedAfter],
          )
        ).rowCount === 1
      );
    },
    async findOperation(idempotencyKey) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // The pass lock: "no record" waits for a pass in progress.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          "attendant-pass:" + idempotencyKey,
        ]);
        const found = await client.query<OperationRecord>(
          `SELECT ${operationColumns} FROM attendant_operations WHERE idempotency_key = $1`,
          [idempotencyKey],
        );
        await client.query("COMMIT");
        return found.rows[0];
      } catch {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Attendant storage operation failed");
      } finally {
        client.release();
      }
    },
  };
}
