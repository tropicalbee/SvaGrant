import type { Pool } from "pg";

export async function migrate(pool: Pool): Promise<void> {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS challenges (
      verifier_id text NOT NULL,
      nonce_hash text NOT NULL,
      request_ref text NOT NULL,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      PRIMARY KEY (verifier_id, nonce_hash)
    )`);
  } catch {
    throw new Error("Challenge migration failed");
  }
}

export async function insertRow(
  pool: Pool,
  verifierId: string,
  nonceHash: string,
  requestRef: string,
  expiresAt: Date,
): Promise<void> {
  await pool.query(
    `INSERT INTO challenges (verifier_id, nonce_hash, request_ref, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [verifierId, nonceHash, requestRef, expiresAt],
  );
}

export async function consumeRow(
  pool: Pool,
  verifierId: string,
  nonceHash: string,
  now: Date,
): Promise<string | undefined> {
  const result = await pool.query<{ request_ref: string }>(
    `UPDATE challenges SET consumed_at = $3
     WHERE verifier_id = $1 AND nonce_hash = $2
       AND consumed_at IS NULL AND expires_at > $3
     RETURNING request_ref`,
    [verifierId, nonceHash, now],
  );
  return result.rows.length === 1 ? result.rows[0]!.request_ref : undefined;
}
