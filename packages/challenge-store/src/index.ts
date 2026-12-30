import { createHash, randomBytes } from "node:crypto";

import type { Pool } from "pg";

import { consumeRow, insertRow, migrate } from "./sql.js";

export interface ChallengeOptions {
  verifierId: string;
  ttlSeconds: number;
  now?: () => Date;
}
export type ConsumeResult =
  { ok: true; requestRef: string } | { ok: false; code: "NONCE_REPLAY" };

const digest = (nonce: string) =>
  createHash("sha256").update(nonce).digest("hex");

export function createChallengeStore(pool: Pool, options: ChallengeOptions) {
  const { verifierId, ttlSeconds, now = () => new Date() } = options;
  if (
    typeof verifierId !== "string" ||
    !verifierId.trim() ||
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > 600
  )
    throw new Error("Invalid challenge configuration");

  function clock(): Date {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new Error("Invalid challenge clock");
    }
    return new Date(value.getTime());
  }

  return {
    migrate: () => migrate(pool),
    async consumeHash(
      requestedVerifierId: string,
      nonceSha256: string,
      at: Date,
    ): Promise<ConsumeResult> {
      if (
        requestedVerifierId !== verifierId ||
        typeof nonceSha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(nonceSha256) ||
        !(at instanceof Date) ||
        !Number.isFinite(at.getTime())
      )
        return { ok: false, code: "NONCE_REPLAY" };
      try {
        const requestRef = await consumeRow(
          pool,
          verifierId,
          nonceSha256,
          new Date(at),
        );
        return requestRef === undefined
          ? { ok: false, code: "NONCE_REPLAY" }
          : { ok: true, requestRef };
      } catch {
        return { ok: false, code: "NONCE_REPLAY" };
      }
    },
    // notAfter only shortens the lifetime: the end of the consent behind it.
    // maxSeconds replaces the store's lifetime for a request a person must
    // carry to a desk, never beyond one day.
    async issue(
      requestRef: string,
      notAfter?: Date,
      maxSeconds: number = ttlSeconds,
    ): Promise<{ nonce: string; expiresAt: Date }> {
      if (
        typeof requestRef !== "string" ||
        !requestRef.trim() ||
        !Number.isInteger(maxSeconds) ||
        maxSeconds < 1 ||
        maxSeconds > 86_400
      ) {
        throw new Error("Invalid challenge request");
      }
      const nonce = randomBytes(32).toString("base64url");
      const at = clock().getTime();
      if (
        notAfter !== undefined &&
        !(notAfter instanceof Date && notAfter.getTime() > at)
      )
        throw new Error("Invalid challenge request");
      const expiresAt = new Date(
        Math.min(at + maxSeconds * 1000, notAfter?.getTime() ?? Infinity),
      );
      try {
        await insertRow(pool, verifierId, digest(nonce), requestRef, expiresAt);
      } catch {
        throw new Error("Challenge issuance failed");
      }
      return { nonce, expiresAt };
    },
    async consume(nonce: string): Promise<ConsumeResult> {
      if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) {
        return { ok: false, code: "NONCE_REPLAY" };
      }
      try {
        const requestRef = await consumeRow(
          pool,
          verifierId,
          digest(nonce),
          clock(),
        );
        return requestRef === undefined
          ? { ok: false, code: "NONCE_REPLAY" }
          : { ok: true, requestRef };
      } catch {
        return { ok: false, code: "NONCE_REPLAY" };
      }
    },
  };
}
