import type { Repository } from "./repository.js";

export async function createApprovalRequest(
  repository: Repository,
  options: {
    subjectProfileId: string;
    requestRef: string;
    expiresAt: Date;
  },
) {
  if (
    typeof options.requestRef !== "string" ||
    !options.requestRef.trim() ||
    !Number.isFinite(options.expiresAt.getTime())
  )
    throw new Error("Invalid approval request");
  const account = await repository.findAccount(options.subjectProfileId);
  if (!account) throw new Error("Unknown approval subject");
  return repository.createRequest(
    account.id,
    options.requestRef,
    options.expiresAt,
  );
}
