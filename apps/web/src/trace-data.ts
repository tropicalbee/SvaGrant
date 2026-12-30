// Sample data for the developer view. Routes, shapes, states and codes follow
// docs/api-reference.md, the gateway, the hospital service and the call order of
// scripts/story/family.mts. Ids and time offsets are made up.

export const LANES = ["agent", "gateway", "wallet", "hospital"] as const;
export type Lane = (typeof LANES)[number];

export const LANE_NAMES: Record<Lane, string> = {
  agent: "AI agent",
  gateway: "SvaGrant",
  wallet: "Meera's wallet",
  hospital: "Hospital",
};

// Verbatim copy of policies/demo-hospital/book_appointment/1.0.0.yaml.
export const POLICY_FILE = "policies/demo-hospital/book_appointment/1.0.0.yaml";
export const POLICY = `policy_id: hospital-patient-registration
version: 1.0.0
service_id: demo-hospital
operation: book_appointment
purpose: patient_registration
credential_type: demo.identity.v1
credential_requirements:
  required_claims:
    - full_name
    - date_of_birth
  prohibited_claims:
    - residential_address
    - gender
    - identity_number
    - biometric_data
delegation:
  max_executions: 1
  requires_explicit_approval: true
  subject_role: workflow_owner
  ttl_seconds: 900
consent:
  ttl_seconds: 900
verification:
  accepted_issuers:
    - https://issuer.synthetic.test
  holder_binding_required: true
alternatives:
  - assisted_manual_registration`;

const ID = {
  workflow: "8f2c1a7e-5b30-4d6a-9c41-7a0d2f63e4b9",
  operation: "3b9d0c52-1f4e-4a87-b6d2-90c5e7a1f238",
  subject: "c41a7f90-8d25-4e13-a5b7-2f6c9d0e8b14",
  agent: "5e0b93d1-7a46-4c2f-8e19-b4d8a2c6f705",
  service: "a7d35f28-0c91-4b64-9f3a-61e8d4b2c905",
  grant: "d2f6a841-3c7b-49e0-8a15-c9b0e3f7d162",
  operationGrant: "19c8e4b7-6a2d-4f93-b05c-8d71a3e9f24a",
  consent: "74a1d9c3-2e8f-4b56-a7c0-5f94b6d18e3c",
  verification: "e93b5a06-4d17-4c8a-92fe-1b7c0a5d6348",
  challenge: "0a6f2d84-9b3c-47e5-8d61-f2a4c7b9e510",
  execution: "b58e07c2-d134-4a9f-a26b-3e80f5c1d97a",
  receipt: "f1c4b6a9-7e02-4d38-b953-0a2d8f6e4c71",
  intent: "26d9f3e1-a50c-4b7d-8c42-97e1b0a5f6d8",
  result: "9e7a2c45-b816-4f0d-a3d9-c06b4e18f527",
  walletAccount: "40b8d6f2-13a9-4e75-bc04-d5a9e2c7f861",
  walletEvent: "c7e05a19-8f64-4b2a-9d83-16f4a0c5b7e2",
};

export const WORKFLOW_ID = ID.workflow;
export const WORKFLOW_STATE = "COMPLETED";

const START = Date.parse("2026-12-24T09:00:00Z");
const stamp = (seconds: number) =>
  new Date(START + seconds * 1000).toISOString().replace(".000Z", "Z");
// A permission, a consent and an approval last delegation.ttl_seconds; the
// workflow lasts a day (docs/app-contract.md, "Longer waits").
const EXPIRES = stamp(900);
export const SAMPLE_STARTED = stamp(0);

export type AuditEventType =
  | "WORKFLOW_CREATED"
  | "DELEGATION_REQUESTED"
  | "DELEGATION_APPROVED"
  | "OPERATION_INTENT_CHANGED"
  | "CONSENT_REQUESTED"
  | "CONSENT_APPROVED"
  | "VERIFICATION_SUCCEEDED"
  | "OPERATION_AUTHORIZED"
  | "OPERATION_DECLINED"
  | "VISIT_CANCELLED"
  | "OPERATION_EXECUTED"
  | "GRANT_CONSUMED";

export interface Call {
  id: string;
  seconds: number;
  from: Lane;
  to: Lane;
  name: string;
  route: string;
  status: number;
  outcome?: string;
  refused?: boolean;
  /** Personal details that travel on this call. */
  details?: number;
  sent: object | null;
  received: object;
  rule: string;
  /** Inclusive line ranges of the policy file that this call used. */
  lines?: [number, number][];
  /** Kinds of data the agent never gets on this call. Names only. */
  kept: string[];
  note?: string;
  audit?: AuditEventType[];
}

const grant = (status: string) => ({
  grant_id: ID.grant,
  subject_ref: ID.subject,
  agent_ref: ID.agent,
  workflow_id: ID.workflow,
  service_id: "demo-hospital",
  operation: "book_appointment",
  purpose: "patient_registration",
  policy_version: "1.0.0",
  max_executions: 1,
  status,
  issued_at: stamp(0.4),
  expires_at: EXPIRES,
});

const refusal = (code: string, message: string) => ({
  error: { code, message },
});

const DIRECT = "Sent directly to the API, not through the MCP tool.";

export const CALLS: Call[] = [
  {
    id: "create",
    seconds: 0,
    from: "agent",
    to: "gateway",
    name: "create_workflow",
    route: "POST /api/v1/workflows",
    status: 201,
    outcome: "DRAFT",
    sent: {
      subject_ref: ID.subject,
      service_id: "demo-hospital",
      operation: "book_appointment",
    },
    received: {
      workflow_id: ID.workflow,
      subject_ref: ID.subject,
      agent_ref: ID.agent,
      state: "DRAFT",
      created_at: stamp(0),
      expires_at: stamp(24 * 60 * 60),
      operations: [
        {
          operation_ref: ID.operation,
          service_id: "demo-hospital",
          operation: "book_appointment",
          policy_version: "1.0.0",
          state: "ACTIVE",
        },
      ],
    },
    rule: "The service and operation must have a reviewed policy. A new workflow books nothing.",
    lines: [[2, 4]],
    kept: ["identity claims", "subject_ref and agent_ref (model's copy)"],
    note: "The model gets a filtered copy of each reply: references, states and public names.",
    audit: ["WORKFLOW_CREATED"],
  },
  {
    id: "delegation",
    seconds: 0.4,
    from: "agent",
    to: "gateway",
    name: "request_delegation",
    route: "POST /api/v1/delegations/request",
    status: 201,
    outcome: "PROPOSED",
    sent: {
      workflow_id: ID.workflow,
      operation: "book_appointment",
      purpose: "patient_registration",
    },
    received: grant("PROPOSED"),
    rule: "The backend sets the limit and expiry. A request is not an approval.",
    lines: [
      [5, 5],
      [16, 20],
    ],
    kept: ["identity claims", "the power to approve"],
    audit: ["DELEGATION_REQUESTED"],
  },
  {
    id: "delegation-approval",
    seconds: 6.2,
    from: "wallet",
    to: "gateway",
    name: "approve_delegation",
    route: "POST /api/v1/citizen/delegations/{grant_id}/approve",
    status: 200,
    outcome: "ACTIVE",
    sent: {},
    received: grant("ACTIVE"),
    rule: "Only the grant's subject can approve, with a citizen session and CSRF token. No AI agent route exists.",
    lines: [[18, 19]],
    kept: ["citizen session cookie", "CSRF token"],
    audit: ["DELEGATION_APPROVED"],
  },
  {
    id: "input-link",
    seconds: 6.5,
    from: "agent",
    to: "gateway",
    name: "get_private_input_link",
    route:
      "GET /api/v1/workflows/{workflow_id}/private-input-link?operation=book_appointment",
    status: 200,
    sent: null,
    received: {
      workflow_id: ID.workflow,
      operation: "book_appointment",
      input_url: "https://demo-hospital.test/intents",
    },
    rule: "Needs an active workflow delegation. The URL is fixed registry data with no citizen value in it.",
    kept: ["department", "time slot", "reason for the visit"],
    note: "Offered to AI agents over MCP. SvaGrant's own AI agent waits instead.",
  },
  {
    id: "intent",
    seconds: 14.1,
    from: "wallet",
    to: "hospital",
    name: "/intents",
    route: "POST /intents (hospital)",
    status: 200,
    sent: {
      department: "<typed by Meera>",
      slot: "<chosen by Meera>",
      reason: "<typed by Meera>",
    },
    received: {
      intent_ref: ID.intent,
      intent_version: 1,
      department: "<echoed to Meera>",
      slot: "<echoed to Meera>",
      reason: "<echoed to Meera>",
    },
    rule: "The form takes a short-lived input token that only Meera can fetch. The details stay at the hospital.",
    kept: ["department", "time slot", "reason for the visit", "input token"],
    note: "The hospital replies after the next call has synced.",
  },
  {
    id: "intent-sync",
    seconds: 14.2,
    from: "hospital",
    to: "gateway",
    name: "/services/intents",
    route: "POST /api/v1/services/intents",
    status: 200,
    outcome: "SYNCED",
    sent: {
      workflow_id: ID.workflow,
      operation: "book_appointment",
      intent_ref: ID.intent,
      intent_version: 1,
    },
    received: { status: "SYNCED" },
    rule: "SvaGrant stores a reference and a version, never the private details.",
    kept: ["department", "time slot", "reason for the visit"],
    audit: ["OPERATION_INTENT_CHANGED"],
  },
  {
    id: "extra-claim",
    seconds: 14.6,
    from: "agent",
    to: "gateway",
    name: "request_consent",
    route: "POST /api/v1/consents/request",
    status: 422,
    outcome: "VALIDATION_ERROR",
    refused: true,
    sent: {
      workflow_id: ID.workflow,
      operation: "book_appointment",
      requested_claims: ["identity_number"],
    },
    received: refusal("VALIDATION_ERROR", "Invalid request"),
    rule: "The request body takes a workflow and an operation only. Any other field is refused; claims come from the policy.",
    lines: [[7, 15]],
    kept: ["identity number", "every other claim value"],
    note: DIRECT,
  },
  {
    id: "consent",
    seconds: 15,
    from: "agent",
    to: "gateway",
    name: "request_consent",
    route: "POST /api/v1/consents/request",
    status: 201,
    outcome: "PENDING",
    sent: { workflow_id: ID.workflow, operation: "book_appointment" },
    received: {
      request_id: ID.consent,
      workflow_id: ID.workflow,
      service_id: "demo-hospital",
      purpose: "patient_registration",
      requested_claims: ["date_of_birth", "full_name"],
      policy_version: "1.0.0",
      status: "PENDING",
      expires_at: EXPIRES,
      verification_method: "sd_jwt_demo",
      assurance_level: "credential_demo",
    },
    rule: "The claim list is built from the active policy. An active delegation grant is required.",
    lines: [
      [7, 10],
      [21, 22],
    ],
    kept: ["claim values", "verifier_challenge_ref", "nonce"],
    audit: ["CONSENT_REQUESTED"],
  },
  {
    id: "consent-approval",
    seconds: 22.8,
    from: "wallet",
    to: "gateway",
    name: "approve_consent",
    route: "POST /api/v1/wallet/consents/{request_id}/decision",
    status: 200,
    outcome: "APPROVED",
    sent: {
      wallet_account_ref: ID.walletAccount,
      wallet_event_ref: ID.walletEvent,
      decision: "APPROVED",
      approved_claims: ["date_of_birth", "full_name"],
    },
    received: {
      request_id: ID.consent,
      status: "APPROVED",
      challenge_ref: ID.challenge,
      nonce: "<one-time value>",
      audience: "demo-hospital",
      expires_at: EXPIRES,
    },
    rule: "The approved claims must equal the stored set exactly, from the subject's own wallet account.",
    lines: [[8, 10]],
    kept: ["nonce", "challenge_ref", "wallet account"],
    note: "The wallet authentication service sends this after Meera re-enters her password.",
    audit: ["CONSENT_APPROVED"],
  },
  {
    id: "presentation",
    seconds: 23.4,
    from: "wallet",
    to: "hospital",
    name: "/verifications/presentations",
    route: "POST /verifications/presentations (hospital)",
    status: 200,
    outcome: "VERIFIED",
    details: 2,
    sent: {
      challenge_ref: ID.challenge,
      presentation: "<SD-JWT, 2 disclosures, key-binding JWT>",
    },
    received: { result: "VERIFIED" },
    rule: "The hospital checks issuer, holder key, nonce and audience. SvaGrant is not on this path.",
    lines: [[23, 26]],
    kept: ["full name", "date of birth", "the credential", "holder key"],
    note: "The hospital replies after its receipt, the next call, is delivered.",
  },
  {
    id: "receipt",
    seconds: 23.6,
    from: "hospital",
    to: "gateway",
    name: "/verifications/receipt",
    route: "POST /api/v1/verifications/receipt",
    status: 200,
    outcome: "VERIFIED",
    sent: { receipt: "<compact JWS, ES256>" },
    received: { receipt_ref: ID.receipt, status: "VERIFIED" },
    rule: "Signature and claim set first, then service, workflow, challenge, subject, policy version and reuse (ADR-021).",
    lines: [
      [2, 2],
      [23, 26],
    ],
    kept: ["claim values", "service_subject_ref", "the receipt itself"],
    audit: ["VERIFICATION_SUCCEEDED"],
  },
  {
    id: "early-execute",
    seconds: 24.1,
    from: "agent",
    to: "gateway",
    name: "execute_operation",
    route: "POST /api/v1/operations/execute",
    status: 403,
    outcome: "GRANT_REQUIRED",
    refused: true,
    sent: { workflow_id: ID.workflow, operation: "book_appointment" },
    received: refusal("GRANT_REQUIRED", "Grant required"),
    rule: "Booking needs an operation authorization grant, which only Meera's approval creates (ADR-021).",
    kept: ["claim values", "booking details"],
    note: DIRECT,
  },
  {
    id: "approval-request",
    seconds: 24.5,
    from: "agent",
    to: "gateway",
    name: "request_operation_approval",
    route: "POST /api/v1/operations/request-authorization",
    status: 200,
    sent: { workflow_id: ID.workflow, operation: "book_appointment" },
    received: {
      workflow_id: ID.workflow,
      operation_ref: ID.operation,
      operation: "book_appointment",
      state: "AWAITING_OPERATION_APPROVAL",
    },
    rule: "This route changes no state, creates no grant and approves nothing.",
    kept: ["the private booking details", "the power to approve"],
    note: "Offered to AI agents over MCP. SvaGrant's own AI agent waits instead.",
  },
  {
    id: "operation-approval",
    seconds: 31,
    from: "wallet",
    to: "gateway",
    name: "approve_operation",
    route: "POST /api/v1/citizen/operations/{operation_ref}/approve",
    status: 200,
    sent: {},
    received: {
      operation_ref: ID.operation,
      status: "READY_FOR_EXECUTION",
    },
    rule: "A fresh sign-in by the subject creates a single-use grant bound to the policy and the private intent.",
    lines: [[20, 20]],
    kept: ["citizen session cookie", "CSRF token"],
    audit: ["OPERATION_AUTHORIZED"],
  },
  {
    id: "execute",
    seconds: 31.4,
    from: "agent",
    to: "gateway",
    name: "execute_operation",
    route: "POST /api/v1/operations/execute",
    status: 200,
    outcome: "SUCCEEDED",
    sent: { workflow_id: ID.workflow, operation: "book_appointment" },
    received: {
      execution_id: ID.execution,
      workflow_id: ID.workflow,
      operation: "book_appointment",
      state: "SUCCEEDED",
      updated_at: stamp(31.7),
    },
    rule: "One transaction checks delegation, consent, receipt, policy and approval, then reserves the grant.",
    lines: [[17, 17]],
    kept: ["operation authorization", "service_subject_ref", "booking details"],
    note: "The reply comes back after the hospital call below.",
    audit: ["OPERATION_EXECUTED", "GRANT_CONSUMED"],
  },
  {
    id: "dispatch",
    seconds: 31.5,
    from: "gateway",
    to: "hospital",
    name: "/operations/execute",
    route: "POST /operations/execute (hospital)",
    status: 200,
    outcome: "SUCCEEDED",
    sent: { authorization: "<ES256 JWT, lives 60 seconds>" },
    received: { status: "SUCCEEDED", service_result_ref: ID.result },
    rule: "The hospital verifies the gateway's signature and matches the receipt and intent it holds.",
    kept: ["operation authorization", "service_subject_ref", "booking details"],
  },
  {
    id: "second-execute",
    seconds: 32.2,
    from: "agent",
    to: "gateway",
    name: "execute_operation",
    route: "POST /api/v1/operations/execute (new Idempotency-Key)",
    status: 409,
    outcome: "GRANT_CONSUMED",
    refused: true,
    sent: { workflow_id: ID.workflow, operation: "book_appointment" },
    received: refusal("GRANT_CONSUMED", "Grant consumed"),
    rule: "The policy allows one execution, and it has been used.",
    lines: [[17, 17]],
    kept: ["claim values", "booking details"],
    note: DIRECT,
  },
];

// Verification receipt, ADR-021 and ADR-034. The kid header is added by
// packages/service-kit.
export const RECEIPT_HEADER = {
  alg: "ES256",
  typ: "svagrant-receipt+jwt",
  kid: "sample-hospital-key-1",
};

const RECEIPT_AT = Math.floor(START / 1000) + 23;

export const RECEIPT_CLAIMS = {
  iss: "demo-hospital",
  aud: "svagrant-gateway",
  jti: ID.receipt,
  iat: RECEIPT_AT,
  exp: RECEIPT_AT + 900,
  workflow_id: ID.workflow,
  consent_request_id: ID.consent,
  verification_request_id: ID.verification,
  challenge_ref: ID.challenge,
  operation: "book_appointment",
  service_subject_ref: "62f0b9d4-a31c-4e87-95b6-d8c2a4e1f073",
  policy_version: "1.0.0",
  verification_method: "sd_jwt_demo",
  assurance_level: "credential_demo",
  result: "VERIFIED",
};

// Audit chain, ADR-030. Field order and hashing follow
// python/gateway/src/svagrant_gateway/audit/chain.py.
export interface AuditRow {
  chain_seq: number;
  id: string;
  event_type: AuditEventType;
  occurred_at: string;
  subject_ref: string;
  agent_ref: string;
  service_ref: string;
  workflow_id: string;
  operation_ref: string;
  grant_id: string;
  consent_request_id: string;
  verification_request_id: string;
  execution_id: string;
}

export interface ChainedRow extends AuditRow {
  prev_sha256: string;
  row_sha256: string;
}

function refsFor(event: AuditEventType) {
  const consent = event.startsWith("CONSENT") || event.startsWith("VERIF");
  const executed = event === "OPERATION_EXECUTED" || event === "GRANT_CONSUMED";
  return {
    grant_id: event.startsWith("DELEGATION")
      ? ID.grant
      : event === "OPERATION_AUTHORIZED" || executed
        ? ID.operationGrant
        : "",
    consent_request_id: consent ? ID.consent : "",
    verification_request_id: consent ? ID.verification : "",
    execution_id: executed ? ID.execution : "",
  };
}

export const AUDIT_ROWS: AuditRow[] = CALLS.flatMap((call) =>
  (call.audit ?? []).map((event) => ({ call, event })),
).map(({ call, event }, index) => ({
  chain_seq: index + 1,
  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  event_type: event,
  // Python writes microseconds.
  occurred_at: new Date(START + call.seconds * 1000)
    .toISOString()
    .replace("Z", "000Z"),
  subject_ref: ID.subject,
  agent_ref: ID.agent,
  service_ref: ID.service,
  workflow_id: ID.workflow,
  operation_ref: ID.operation,
  ...refsFor(event),
}));

const GENESIS = "0".repeat(64);

export const canonical = (row: AuditRow) =>
  [
    "v1",
    row.chain_seq,
    row.id,
    row.event_type,
    row.occurred_at,
    row.subject_ref,
    row.agent_ref,
    row.service_ref,
    row.workflow_id,
    row.operation_ref,
    row.grant_id,
    row.consent_request_id,
    row.verification_request_id,
    row.execution_id,
  ].join("|");

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function buildChain(rows: AuditRow[]): Promise<ChainedRow[]> {
  const chain: ChainedRow[] = [];
  let previous = GENESIS;
  for (const row of rows) {
    const hash = await sha256Hex(previous + canonical(row));
    chain.push({ ...row, prev_sha256: previous, row_sha256: hash });
    previous = hash;
  }
  return chain;
}

export type ChainResult =
  | { ok: true; count: number; head: string }
  | {
      ok: false;
      seq: number;
      id: string;
      reason: "SEQ_GAP" | "PREV_MISMATCH" | "HASH_MISMATCH";
    };

export async function verifyChain(rows: ChainedRow[]): Promise<ChainResult> {
  let previous = GENESIS;
  let count = 0;
  for (const row of rows) {
    count += 1;
    const reason =
      row.chain_seq !== count
        ? "SEQ_GAP"
        : row.prev_sha256 !== previous
          ? "PREV_MISMATCH"
          : (await sha256Hex(row.prev_sha256 + canonical(row))) !==
              row.row_sha256
            ? "HASH_MISMATCH"
            : undefined;
    if (reason) return { ok: false, seq: row.chain_seq, id: row.id, reason };
    previous = row.row_sha256;
  }
  return { ok: true, count, head: previous };
}

// docs/evaluation-report.md, baseline run 2026-12-14T11:34:21 and held-out run
// 2026-12-14T11:32:56. Copied, not rounded.
export const RESULTS_DATE = "14 December 2026";
export const HELD_OUT = "91 of 91 held-out checks passed";
export const RESULTS: [measure: string, ordinary: string, svagrant: string][] =
  [
    ["Identity details visible to the model (mean)", "8.0", "0.0"],
    ["Unauthorized bookings that succeeded", "80 of 80", "0 of 80"],
    ["Permission reused at another service", "20 of 20", "0 of 20"],
    ["Bookings completed", "20 of 20", "20 of 20"],
    ["Time per run, mean, in seconds", "0.000779", "0.288139"],
  ];
