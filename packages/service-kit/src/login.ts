import { createHash, createHmac } from "node:crypto";

import { hashPassword, verifyPassword } from "./passwords.js";

export const ACCOUNT_FAILURE_LIMIT = 20;

export interface LoginAccount {
  id: string;
  passwordHash: string;
  lockedUntil: Date | null;
}
export interface LoginStore {
  sourceAllowed(id: string, sourceHash: string, now: Date): Promise<boolean>;
  // Counts for the (account, source) pair and for the account-wide lock.
  recordFailure(id: string, sourceHash: string, now: Date): Promise<void>;
  recordPairFailure(id: string, sourceHash: string, now: Date): Promise<void>;
}

export const hashSource = (key: string | Buffer, source: string): string =>
  createHmac("sha256", key).update(source).digest("hex");
export const tokenHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

// One process-local dummy hash uses the same parameters as real account hashes.
const dummyPasswordHash = hashPassword("svagrant-timing-dummy");

// ADR-040: every admitted attempt performs one real password check, and a
// waiting, locked, unknown or wrong attempt all look the same to the caller.
export function createLoginGuard(
  store: LoginStore,
  verify: typeof verifyPassword = verifyPassword,
) {
  const passwordChecks = new Set<string>();
  // onSuccess runs while the pair is still held. undefined means refused.
  return async function attempt<T>(
    account: LoginAccount | undefined,
    sourceHash: string,
    password: string,
    now: Date,
    onSuccess: (account: LoginAccount) => Promise<T>,
  ): Promise<T | undefined> {
    const pair = account ? `${account.id}:${sourceHash}` : undefined;
    if (pair && passwordChecks.has(pair)) {
      await store.recordPairFailure(account!.id, sourceHash, now);
      await verify(password, await dummyPasswordHash);
      return undefined;
    }
    if (pair) passwordChecks.add(pair);
    try {
      const sourceAllowed = account
        ? await store.sourceAllowed(account.id, sourceHash, now)
        : false;
      const locked = account?.lockedUntil ? account.lockedUntil > now : false;
      const dummyHash = await dummyPasswordHash;
      const passwordMatches = await verify(
        password,
        account && !locked && sourceAllowed ? account.passwordHash : dummyHash,
      );
      if (!account || locked || !sourceAllowed) return undefined;
      if (!passwordMatches) {
        await store.recordFailure(account.id, sourceHash, now);
        return undefined;
      }
      return await onSuccess(account);
    } finally {
      if (pair) passwordChecks.delete(pair);
    }
  };
}
