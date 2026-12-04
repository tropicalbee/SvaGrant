import type { ApprovalRequest, Session } from "./repository.js";

export type ApprovalError =
  "SESSION_INVALID" | "REQUEST_NOT_FOUND" | "NOT_SUBJECT" | "REAUTH_REQUIRED";
export type ApprovalResult =
  { ok: true; approvalEventId: string } | { ok: false; error: ApprovalError };

export function activeSession(
  session: Session | undefined,
  now: Date,
): session is Session {
  return (
    !!session &&
    session.revokedAt === null &&
    session.expiresAt.getTime() > now.getTime()
  );
}

export function freshReauth(session: Session, now: Date): boolean {
  return (
    !!session.reauthenticatedAt &&
    now.getTime() - session.reauthenticatedAt.getTime() <= 300000 &&
    session.reauthenticatedAt.getTime() <= now.getTime()
  );
}

export function approvalError(
  session: Session | undefined,
  request: ApprovalRequest | undefined,
  now: Date,
): ApprovalError | undefined {
  if (!activeSession(session, now)) return "SESSION_INVALID";
  if (
    !request ||
    request.decidedAt !== null ||
    request.expiresAt.getTime() <= now.getTime()
  )
    return "REQUEST_NOT_FOUND";
  if (session.accountId !== request.subjectAccountId) return "NOT_SUBJECT";
  if (!freshReauth(session, now)) return "REAUTH_REQUIRED";
  return undefined;
}
