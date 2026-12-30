// What the developer page works with: one run, whether it is the sample or the
// visitor's own workflow from GET /workflows/{id}/trace.
import { clock, day } from "@/booking/words";
import {
  AUDIT_ROWS,
  buildChain,
  CALLS,
  canonical,
  LANE_NAMES as SAMPLE_NAMES,
  POLICY,
  POLICY_FILE,
  RECEIPT_CLAIMS,
  RECEIPT_HEADER,
  SAMPLE_STARTED,
  type ChainedRow,
} from "@/trace-data";

// policies/demo-attendant/issue_attendant_pass/1.0.0.yaml, for the pass calls.
export const ATTENDANT_POLICY = `policy_id: hospital-attendant-registration
version: 1.0.0
service_id: demo-attendant
operation: issue_attendant_pass
purpose: attendant_registration
credential_type: demo.identity.v1
credential_requirements:
  required_claims:
    - full_name
    - age_over_18
delegation:
  max_executions: 1
  requires_explicit_approval: true
  requires_linked_appointment: true
  subject_role: invited_participant
  ttl_seconds: 900
consent:
  ttl_seconds: 900
verification:
  accepted_issuers:
    - https://issuer.synthetic.test
  holder_binding_required: true
alternatives: []`;

const HOSPITAL = { file: POLICY_FILE, text: POLICY };
const ATTENDANT = {
  file: "policies/demo-attendant/issue_attendant_pass/1.0.0.yaml",
  text: ATTENDANT_POLICY,
};

/** The MCP server's tools (docs/mcp-reference.md). */
export const TOOLS: Record<string, string> = {
  discover_services: "List public descriptions of available services.",
  get_service_requirements: "Read reviewed service requirements.",
  get_alternative_methods: "List supported alternative verification methods.",
  create_workflow: "Create a proposed workflow for the configured citizen.",
  request_delegation: "Create a delegation request for the citizen to decide.",
  request_identity_verification: "Request policy-bound identity verification.",
  get_workflow_status: "Read the restricted state of an accessible workflow.",
  get_pending_actions: "List the workflow's required human action.",
  execute_authorized_operation: "Execute a citizen-authorized operation.",
  invite_participant: "Propose an invitation for the owner to approve.",
  cancel_pending_workflow: "Cancel pending activity in the caller's workflow.",
  get_private_input_link: "Read the reviewed public service input form URL.",
  request_operation_authorization: "Request citizen operation approval.",
  reconcile_pending_operation:
    "Ask the service how an unanswered booking ended.",
};
/** The name a call has here, where the tool has another. */
export const TOOL_OF: Record<string, string> = {
  request_consent: "request_identity_verification",
  execute_operation: "execute_authorized_operation",
  request_operation_approval: "request_operation_authorization",
  get_workflow: "get_workflow_status",
  cancel_workflow: "cancel_pending_workflow",
  create_invitation: "invite_participant",
  reconcile_pending: "reconcile_pending_operation",
};

const FIXES: Record<string, string> = {
  VALIDATION_ERROR:
    "Send only the fields this route takes, with allowed values.",
  REAUTH_REQUIRED: "The person signs in again, then call again.",
  UNAUTHENTICATED: "Sign in again and use the new token.",
  FORBIDDEN: "Call with the caller this route is for.",
  NOT_FOUND: "Use a reference that belongs to this caller.",
  CONFLICT: "Read the workflow state, then call the step that fits it.",
  CONSENT_REQUIRED: "Wait until the details have been shared and checked.",
  CONSENT_REJECTED: "The person said no. Do not ask again.",
  CONSENT_EXPIRED: "Ask for consent again.",
  GRANT_REQUIRED:
    "Wait until the person has approved this step, then call again.",
  GRANT_REVOKED: "The person took the permission back. Stop.",
  GRANT_CONSUMED:
    "Don’t call again. The one execution was used. A new one needs a new approval.",
  POLICY_DENIED: "Ask only for what the policy allows.",
  POLICY_CHANGED: "Ask for a new approval under the new policy.",
  CLAIM_NOT_ALLOWED: "Ask only for the claims the policy names.",
  SUBJECT_MISMATCH: "Only the person this is for can approve it.",
  VERIFIER_MISMATCH: "Send the details to the service that asked for them.",
  INVALID_SIGNATURE: "Sign with the key the gateway knows for this caller.",
  UNTRUSTED_ISSUER: "Use a credential from an accepted issuer.",
  NONCE_REPLAY: "Ask for a new challenge.",
  CREDENTIAL_EXPIRED: "Get a new credential.",
  PRIVATE_REFERENCE_INVALID: "Send the form again and use its new reference.",
  SLOT_UNAVAILABLE: "Choose another time.",
  EXECUTION_UNKNOWN: "Read the state before doing anything. Do not repeat it.",
  RATE_LIMITED: "Wait for the time in Retry-After, then call again.",
  INTERNAL_ERROR: "Read the state before calling again.",
};

export type Lane = "agent" | "gateway" | "wallet" | "hospital" | "attendant";
const ORDER: Lane[] = ["agent", "gateway", "wallet", "hospital", "attendant"];

export interface RunCall {
  id: string;
  seconds: number;
  from: Lane;
  to: Lane;
  name: string;
  route: string;
  status: number;
  outcome?: string;
  refused: boolean;
  details?: number;
  sent: object | null;
  received: object;
  rule: string;
  fix?: string;
  mcp?: string;
  policy: { file: string; text: string };
  lines: [number, number][];
  kept?: string[];
  note?: string;
  audit?: string[];
}

export interface Run {
  sample: boolean;
  title: string;
  lead: string;
  started: string;
  lanes: Lane[];
  names: Record<Lane, string>;
  /** Only the newest calls were kept. */
  truncated?: boolean;
  calls: RunCall[];
  rows: ChainedRow[];
  receipts: { header?: object; claims: object }[];
}

export interface Trace {
  workflow_id: string;
  state: string;
  calls: {
    id: string;
    at: string;
    from: "agent" | "wallet" | "hospital" | "attendant" | "citizen";
    name: string;
    route: string;
    status: number;
    code: string | null;
    sent: Record<string, unknown>;
    received: Record<string, unknown>;
    rule: string | null;
    policy_lines: [number, number][];
  }[];
  audit: ChainedRow[];
  receipts: object[];
  truncated: boolean;
}

const NAMES: Record<Lane, string> = {
  agent: "AI agent",
  gateway: "SvaGrant",
  wallet: "Wallet",
  hospital: "Hospital",
  attendant: "Pass desk",
};

export function startedAt(at: string, now: number) {
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  const date = day(at).split(" ").slice(1).join(" ");
  return `${today ? "today" : date} at ${clock(at)}`;
}

const counted = (calls: RunCall[], truncated = false) => {
  const refused = calls.filter((call) => call.refused).length;
  // With older calls gone these are not totals.
  return truncated
    ? `Of the newest ${calls.length} calls, ${refused} refused.`
    : `${calls.length} calls, ${refused} refused.`;
};

const fixFor = (refused: boolean, code?: string) =>
  refused && code ? FIXES[code] : undefined;

const SAMPLE_FIXES: Record<string, string> = {
  "extra-claim":
    "Remove requested_claims. Send only workflow_id and operation.",
};

export async function sampleRun(now: number): Promise<Run> {
  const calls = CALLS.map((call): RunCall => ({
    ...call,
    refused: Boolean(call.refused),
    fix: SAMPLE_FIXES[call.id] ?? fixFor(Boolean(call.refused), call.outcome),
    mcp: call.from === "agent" ? (TOOL_OF[call.name] ?? call.name) : undefined,
    policy: HOSPITAL,
    lines: call.lines ?? [],
  }));
  // Details count only if a call that touches the agent carries them.
  const seen = calls
    .filter((call) => call.from === "agent" || call.to === "agent")
    .reduce((sum, call) => sum + (call.details ?? 0), 0);
  return {
    sample: true,
    title: `Book a visit, ${startedAt(SAMPLE_STARTED, now)}`,
    lead: `Booked. ${counted(calls)} The AI agent received ${seen || "no"} personal details.`,
    started: SAMPLE_STARTED,
    lanes: ["agent", "gateway", "wallet", "hospital"],
    names: { ...NAMES, ...SAMPLE_NAMES },
    calls,
    rows: await buildChain(AUDIT_ROWS),
    receipts: [{ header: RECEIPT_HEADER, claims: RECEIPT_CLAIMS }],
  };
}

const STATE_WORDS: Record<string, string> = {
  COMPLETED: "Booked",
  // Booked, and the pass for someone coming along ended without one.
  PARTIALLY_COMPLETED: "Booked",
  CANCELLED: "Stopped",
  EXPIRED: "Time ran out",
  FAILED: "Not booked",
};
// The state is the same whether the visit was booked first.
export const stateWord = (state: string, wasBooked = false) =>
  state === "CANCELLED" && wasBooked
    ? "Cancelled"
    : (STATE_WORDS[state] ?? "Not finished");

export function liveRun(
  trace: Trace,
  createdAt: string,
  person: string,
  now: number,
): Run {
  const start = Date.parse(trace.calls[0]?.at ?? createdAt);
  const calls = trace.calls.map((call): RunCall => {
    const from = call.from === "citizen" ? "wallet" : call.from;
    const refused = call.status >= 400;
    const answer = call.received.state ?? call.received.status;
    const outcome =
      call.code ?? (typeof answer === "string" ? answer : undefined);
    const attendant =
      from === "attendant" ||
      [call.sent.operation, call.received.operation].includes(
        "issue_attendant_pass",
      );
    return {
      id: call.id,
      seconds: (Date.parse(call.at) - start) / 1000,
      from,
      to: "gateway",
      name: call.name,
      route: call.route,
      status: call.status,
      outcome,
      refused,
      sent: Object.keys(call.sent).length ? call.sent : null,
      received: call.received,
      rule: call.rule ?? "",
      fix: fixFor(refused, call.code ?? undefined),
      mcp: from === "agent" ? (TOOL_OF[call.name] ?? call.name) : undefined,
      policy: attendant ? ATTENDANT : HOSPITAL,
      lines: call.policy_lines,
    };
  });
  const used = new Set<Lane>(["gateway", ...calls.map((call) => call.from)]);
  return {
    sample: false,
    title: `Book a visit, ${startedAt(createdAt, now)}`,
    lead: `${stateWord(
      trace.state,
      trace.audit.some((row) => row.event_type === "VISIT_CANCELLED"),
    )}. ${counted(calls, trace.truncated)}`,
    truncated: trace.truncated,
    started: createdAt,
    lanes: ORDER.filter((lane) => used.has(lane)),
    names: { ...NAMES, wallet: `${person}’s wallet` },
    calls,
    rows: trace.audit,
    receipts: trace.receipts.map((claims) => ({ claims })),
  };
}

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

// The chain is the whole gateway's, so one workflow's rows are not next to each
// other: each row is checked against its own hash.
export async function checkRows(rows: ChainedRow[]) {
  const hashes = await Promise.all(
    rows.map((row) => sha256Hex(row.prev_sha256 + canonical(row))),
  );
  return {
    total: rows.length,
    changed: rows
      .filter((row, i) => row.row_sha256 !== hashes[i])
      .map((row) => row.chain_seq),
  };
}

/** What "Change a row" does: another time, the same stored hash. */
export const changeRow = (rows: ChainedRow[], at: number): ChainedRow[] =>
  rows.map((row, i) =>
    i === Math.min(at, rows.length) - 1
      ? {
          ...row,
          event_type:
            row.event_type === "OPERATION_DECLINED"
              ? "OPERATION_AUTHORIZED"
              : "OPERATION_DECLINED",
        }
      : row,
  );

export interface KeyPlace {
  /** The details lie over the page. */
  overlay: boolean;
  detailsOpen: boolean;
  /** Focus is on a call, or nowhere. */
  onCall: boolean;
}

export function keyAction(
  event: {
    key: string;
    ctrlKey: boolean;
    altKey: boolean;
    target: unknown;
  },
  place: KeyPlace,
) {
  const target = event.target as {
    tagName?: string;
    isContentEditable?: boolean;
  } | null;
  if (
    event.altKey ||
    target?.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "")
  )
    return;
  const key = event.key.toLowerCase();
  if (event.ctrlKey) {
    if (key === "b") return "side" as const;
    if (key === "i") return "details" as const;
    return;
  }
  if (key === "escape" && place.overlay && place.detailsOpen)
    return "close" as const;
  if (!place.onCall) return;
  if (key === "arrowdown") return "next" as const;
  if (key === "arrowup") return "previous" as const;
}

export const LIMITS = { side: [220, 400], details: [340, 720] } as const;
export const clamp = (value: number, [low, high]: readonly [number, number]) =>
  Math.round(Math.min(high, Math.max(low, value)));

export interface Prefs {
  side: boolean;
  details: boolean;
  sideWidth: number;
  detailsWidth: number;
}

/** Below 761 px the panels fill the screen; below 1181 the details lie over. */
export function readPrefs(stored: string | null, width: number): Prefs {
  let saved: Partial<Prefs> = {};
  try {
    saved = (JSON.parse(stored ?? "{}") as Partial<Prefs> | null) ?? {};
  } catch {
    /* a broken value is as good as none */
  }
  const yes = (value: unknown, otherwise: boolean) =>
    typeof value === "boolean" ? value : otherwise;
  return {
    side: yes(saved.side, width > 760),
    details: yes(saved.details, width > 1180),
    sideWidth: clamp(Number(saved.sideWidth) || 264, LIMITS.side),
    detailsWidth: clamp(Number(saved.detailsWidth) || 420, LIMITS.details),
  };
}
