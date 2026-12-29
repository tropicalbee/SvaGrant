import { randomUUID } from "node:crypto";
import { scanTranscript, type AgentResponse } from "./leak.mts";
import {
  personValues,
  privateValues,
  recordForbidden,
  type PersonRecord,
  type PrivateRecord,
} from "./private-values.mts";

export type ObjectBody = Record<string, unknown>;

export function object(value: unknown): ObjectBody {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error();
  return value as ObjectBody;
}
export function string(body: ObjectBody, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || !value) throw new Error();
  return value;
}
export function strings(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item): item is string => typeof item === "string")
  )
    throw new Error();
  return value;
}
export function claimValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object")
    return Object.values(value).flatMap(claimValues);
  return [];
}
export function need(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error();
  return value;
}

// Values of the private form. They must never reach the gateway or the agent.
// The department is one of the hospital's fixed list: the scan looks for its id,
// which the display name contains too. The reason carries a made-up marker.
export const DEPARTMENT_ID = "cardiology";
export const DEPARTMENT_MARKER = DEPARTMENT_ID;
export const REASON_MARKER = "TEST_PRIVATE_REASON_story";

export type Watch = "agent" | "owner";

// One story run: the step label for the failure line, what the agent saw, what
// the workflow owner read, and every value that must stay out of both.
export class Run {
  step = "configuration";
  readonly transcript: AgentResponse[] = [];
  readonly ownerSide: AgentResponse[] = [];
  forbidden: string[] = [];
  record: PrivateRecord | undefined;
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  async start(record: PrivateRecord): Promise<void> {
    this.record = record;
    await this.capture({});
  }

  // Newly learned values re-scan everything seen so far, in both directions.
  async capture(
    added: Partial<Omit<PrivateRecord, "workflow_id">>,
  ): Promise<void> {
    if (!this.record) throw new Error();
    this.record = await recordForbidden(
      this.file,
      this.record,
      added,
      this.transcript,
    );
    this.forbidden = privateValues(this.record, false);
    scanTranscript(this.ownerSide, this.ownerForbidden());
  }

  async captureTara(added: Partial<PersonRecord>): Promise<void> {
    const tara = this.record?.tara;
    if (!tara) throw new Error();
    await this.capture({ tara: { ...tara, ...added } });
  }

  say(line: string): void {
    console.log(`story: ${line}`);
  }

  // What the gateway answers the owner: their own values may appear, the invited
  // person's and the private form's (which the gateway never gets) must not.
  ownerForbidden(): string[] {
    const tara = this.record?.tara;
    return [
      ...(tara ? personValues(tara) : []),
      ...(this.record?.markers ?? []),
    ];
  }

  finish(): void {
    if (!this.record) throw new Error();
    privateValues(this.record);
    scanTranscript(this.transcript, this.forbidden);
    scanTranscript(this.ownerSide, this.ownerForbidden());
  }
}

export interface CallResult {
  body: ObjectBody;
  response: Response;
}

// expected: an exact status, or "refused" for any 4xx with the error envelope.
export async function call(
  run: Run,
  label: string,
  origin: string,
  path: string,
  expected: number | "refused",
  options: {
    body?: unknown;
    headers?: Record<string, string>;
    watch?: Watch;
  } = {},
): Promise<CallResult> {
  run.step = label;
  const { body, headers = {}, watch } = options;
  const response = await fetch(new URL(path, origin), {
    method: body === undefined ? "GET" : "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const seen: AgentResponse = {
    body: text,
    headers: Object.fromEntries(response.headers),
  };
  if (watch === "agent") {
    run.transcript.push(seen);
    scanTranscript(run.transcript, run.forbidden);
  } else if (watch === "owner") {
    run.ownerSide.push(seen);
    scanTranscript(run.ownerSide, run.ownerForbidden());
  }
  const accepted =
    expected === "refused"
      ? response.status >= 400 && response.status < 500
      : response.status === expected;
  if (!accepted) throw new Error();
  return { body: text ? object(JSON.parse(text)) : {}, response };
}

// The agent's view: bearer token, and a fresh idempotency key for every write.
export function agentCall(run: Run, env: NodeJS.ProcessEnv, gateway: string) {
  return (
    label: string,
    path: string,
    expected: number | "refused",
    body?: unknown,
  ) =>
    call(run, label, gateway, path, expected, {
      body,
      watch: "agent",
      headers: {
        authorization: `Bearer ${need(env, "SVAGRANT_AGENT_TOKEN")}`,
        ...(body === undefined ? {} : { "Idempotency-Key": randomUUID() }),
      },
    });
}

export interface Person {
  profile: string;
  password: string;
  walletHeaders: Record<string, string>;
  citizenHeaders: Record<string, string>;
}

// Each person signs in as themselves: own wallet session, own gateway cookie.
export async function signIn(
  run: Run,
  env: NodeJS.ProcessEnv,
  profile: string,
  password: string,
): Promise<Person> {
  const walletAuth = need(env, "SVAGRANT_WALLET_AUTH_URL");
  const gateway = need(env, "SVAGRANT_GATEWAY_URL");
  const session = (
    await call(
      run,
      `${profile} wallet login`,
      walletAuth,
      "/v1/sessions",
      201,
      {
        body: { profileId: profile, password },
      },
    )
  ).body;
  const walletHeaders = { authorization: `Bearer ${string(session, "token")}` };
  await call(
    run,
    `${profile} gateway reauthentication`,
    walletAuth,
    "/v1/sessions/reauth",
    204,
    { body: { password }, headers: walletHeaders },
  );
  const assertion = (
    await call(
      run,
      `${profile} citizen assertion`,
      walletAuth,
      "/v1/gateway-assertions",
      200,
      { body: {}, headers: walletHeaders },
    )
  ).body;
  const citizen = await call(
    run,
    `${profile} citizen session`,
    gateway,
    "/api/v1/citizen-sessions",
    201,
    { body: { assertion: string(assertion, "assertion") } },
  );
  const cookie = citizen.response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie?.startsWith("__Host-svagrant_session=")) throw new Error();
  return {
    profile,
    password,
    walletHeaders,
    citizenHeaders: {
      cookie,
      "X-CSRF-Token": string(citizen.body, "csrf_token"),
    },
  };
}

// The attendant keeps no claim value and learns nothing about the booking (PRIV-10).
// Its own pseudonym for the invited person is legitimate there, so Tara's refs are left out.
export function attendantForbidden(record: PrivateRecord): string[] {
  const { tara, ...owner } = record;
  return [
    ...personValues(owner),
    ...(tara?.claims ?? []),
    ...(record.markers ?? []),
    ...(record.invitation_token ? [record.invitation_token] : []),
    ...(record.input_token ? [record.input_token] : []),
  ];
}

export interface Booking {
  status: string;
  slot: string;
  serviceResultRef: string;
}

export interface EndState {
  workflowState: string;
  operationStates: Record<string, string>;
  booking: Booking | undefined;
  passCount: number;
  verifiedAttendantReceipts: number;
  // HTTP status of the agent's execute call for the invited person's operation.
  taraExecuteStatus: number | undefined;
}

// Pure end-state checks: each returns the list of broken expectations, so a test
// can prove every one of them can fail.
export function declineProblems(expected: Booking, actual: EndState): string[] {
  const problems: string[] = [];
  if (actual.workflowState !== "PARTIALLY_COMPLETED")
    problems.push("workflow is not PARTIALLY_COMPLETED");
  if (!actual.booking) problems.push("owner booking is missing");
  else {
    if (actual.booking.status !== "SUCCEEDED")
      problems.push("owner booking is not SUCCEEDED");
    if (actual.booking.slot !== expected.slot)
      problems.push("owner booking slot changed");
    if (actual.booking.serviceResultRef !== expected.serviceResultRef)
      problems.push("owner booking receipt changed");
  }
  if (actual.passCount !== 0) problems.push("an attendant pass exists");
  if (actual.verifiedAttendantReceipts !== 0)
    problems.push("an attendant receipt is VERIFIED");
  if (actual.taraExecuteStatus === undefined || actual.taraExecuteStatus < 400)
    problems.push("the agent could still execute the declined operation");
  return problems;
}

export function approveProblems(expected: Booking, actual: EndState): string[] {
  const problems: string[] = [];
  if (actual.workflowState !== "COMPLETED")
    problems.push("workflow is not COMPLETED");
  const states = Object.values(actual.operationStates);
  if (states.length !== 2 || states.some((state) => state !== "COMPLETED"))
    problems.push("both operations are not COMPLETED");
  if (!actual.booking || actual.booking.slot !== expected.slot)
    problems.push("owner booking is missing or moved");
  if (actual.passCount !== 1) problems.push("the attendant pass is missing");
  if (actual.verifiedAttendantReceipts !== 1)
    problems.push("the attendant receipt is not VERIFIED once");
  return problems;
}

export function assertNoProblems(problems: string[]): void {
  if (problems.length) throw new Error(problems.join("; "));
}
