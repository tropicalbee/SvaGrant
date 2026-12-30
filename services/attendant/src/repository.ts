export interface ChallengeBinding {
  challengeRef: string;
  nonceSha256: string;
  consentRequestId: string;
  verificationRequestId: string;
  workflowId: string;
  operation: string;
  policyVersion: string;
  requiredClaims: string[];
}
// Verified fields only. The attendant keeps no claim value of any kind.
export interface IssuedReceipt {
  receiptRef: string;
  serviceSubjectRef: string;
  workflowId: string;
  operation: string;
  result: "VERIFIED" | "REJECTED";
}
// A pass is tied to an opaque appointment reference and nothing else.
export interface PassRecord {
  passRef: string;
  idempotencyKey: string;
  workflowId: string;
  receiptRef: string;
  serviceSubjectRef: string;
  appointmentRef: string;
  status: "ISSUED";
}
// The outcome recorded under one idempotency key: a pass or a fixed failure code.
export interface OperationRecord {
  idempotencyKey: string;
  status: "SUCCEEDED" | "FAILED";
  code: string | null;
  serviceResultRef: string | null;
  // Made with a pass and replayed with it; absent for a failure.
  passCode?: string | null;
}
export interface PassInput {
  idempotencyKey: string;
  workflowId: string;
  receiptRef: string;
  serviceSubjectRef: string;
  // Undefined when the workflow has no linked appointment: the failure is recorded, no pass is made.
  appointmentRef: string | undefined;
  // The authorization's expiry and the service clock, read inside the pass lock.
  expiresAt: Date;
  now: () => Date;
}
export class ExpiredAuthorizationError extends Error {
  constructor() {
    super("Attendant authorization expired before storage");
  }
}
export interface Repository {
  migrate(): Promise<void>;
  // Stores the binding, replacing an unconsumed one for the same ref. Returns false when the ref was already consumed.
  saveBinding(binding: ChallengeBinding): Promise<boolean>;
  markBindingConsumed(challengeRef: string): Promise<void>;
  findBinding(challengeRef: string): Promise<ChallengeBinding | undefined>;
  recordReceipt(receipt: IssuedReceipt): Promise<void>;
  findReceipt(receiptRef: string): Promise<IssuedReceipt | undefined>;
  // The link holds a workflow id and an opaque appointment reference, nothing else.
  // The same pair again is LINKED; a different reference for a linked workflow is CONFLICT and changes nothing.
  linkAppointment(
    workflowId: string,
    appointmentRef: string,
  ): Promise<"LINKED" | "CONFLICT">;
  findAppointmentLink(workflowId: string): Promise<string | undefined>;
  // For good: no pass of the workflow is live, and none is issued on it again,
  // also when nothing is linked yet. Repeating it changes nothing.
  revoke(workflowId: string): Promise<void>;
  // Atomic per idempotency key: a repeat returns the outcome already recorded, pass or failure.
  issuePass(input: PassInput): Promise<OperationRecord>;
  // True only for a pass issued with this code after the given time, not revoked.
  passIsLive(passCode: string, issuedAfter: Date): Promise<boolean>;
  findOperation(idempotencyKey: string): Promise<OperationRecord | undefined>;
}
