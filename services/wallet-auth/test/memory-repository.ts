import { randomUUID } from "node:crypto";

import { activeSession, approvalError } from "../src/policy.js";
import type {
  Account,
  ApprovalEvent,
  ApprovalRequest,
  Repository,
  Session,
} from "../src/repository.js";

// Persistence substitute only: approval/session policy calls the real production guards.
export function memoryRepository() {
  const accounts = new Map<string, Account>();
  const sessions = new Map<string, Session>();
  const requests = new Map<string, ApprovalRequest>();
  const events: ApprovalEvent[] = [];
  const repository: Repository = {
    migrate: () => Promise.resolve(),
    createAccount(profileId, passwordHash) {
      if ([...accounts.values()].some((a) => a.profileId === profileId))
        return Promise.resolve(undefined);
      const account: Account = {
        id: randomUUID(),
        profileId,
        passwordHash,
        failedAttempts: 0,
        lockedUntil: null,
      };
      accounts.set(account.id, account);
      return Promise.resolve(structuredClone(account));
    },
    findAccount(profileId) {
      return Promise.resolve(
        structuredClone(
          [...accounts.values()].find((a) => a.profileId === profileId),
        ),
      );
    },
    findAccountById(id) {
      return Promise.resolve(structuredClone(accounts.get(id)));
    },
    recordFailure(accountId, now) {
      const account = accounts.get(accountId)!;
      if (!account.lockedUntil || account.lockedUntil <= now) {
        if (account.lockedUntil) {
          account.failedAttempts = 0;
          account.lockedUntil = null;
        }
        account.failedAttempts += 1;
        if (account.failedAttempts >= 5)
          account.lockedUntil = new Date(now.getTime() + 900000);
      }
      return Promise.resolve();
    },
    createSession(accountId, tokenHash, now) {
      const account = accounts.get(accountId)!;
      if (account.lockedUntil && account.lockedUntil > now)
        return Promise.resolve(undefined);
      account.failedAttempts = 0;
      account.lockedUntil = null;
      const session: Session = {
        tokenHash,
        accountId,
        expiresAt: new Date(now.getTime() + 1800000),
        reauthenticatedAt: null,
        revokedAt: null,
      };
      sessions.set(tokenHash, session);
      return Promise.resolve(structuredClone(session));
    },
    findSession(hash) {
      return Promise.resolve(structuredClone(sessions.get(hash)));
    },
    reauthenticate(hash, now) {
      const session = sessions.get(hash);
      if (!activeSession(session, now)) return Promise.resolve(false);
      const account = accounts.get(session.accountId)!;
      if (account.lockedUntil && account.lockedUntil > now)
        return Promise.resolve(false);
      session.reauthenticatedAt = new Date(now);
      return Promise.resolve(true);
    },
    revokeSession(hash, now) {
      const session = sessions.get(hash);
      if (session) session.revokedAt = new Date(now);
      return Promise.resolve();
    },
    createRequest(subjectAccountId, requestRef, expiresAt) {
      const request: ApprovalRequest = {
        id: randomUUID(),
        subjectAccountId,
        requestRef,
        expiresAt: new Date(expiresAt),
        decidedAt: null,
      };
      requests.set(request.id, request);
      return Promise.resolve(structuredClone(request));
    },
    approve(hash, requestId, now) {
      const session = sessions.get(hash);
      const request = requests.get(requestId);
      const error = approvalError(session, request, now);
      if (error) return Promise.resolve({ ok: false, error });
      const id = randomUUID();
      request!.decidedAt = new Date(now);
      events.push({
        id,
        requestId,
        accountId: session!.accountId,
        approvedAt: new Date(now),
      });
      return Promise.resolve({ ok: true, approvalEventId: id });
    },
  };
  return { repository, accounts, sessions, requests, events };
}
