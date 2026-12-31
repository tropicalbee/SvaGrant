import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { indexedDB } from "fake-indexeddb";
import pg from "pg";
import {
  WalletStore,
  requestCredential,
  buildPresentation,
  sendPresentation,
} from "../../packages/wallet-core/src/index.js";
import { readEnv } from "../dev/setup.mts";
import { scanRows } from "./leak.mts";
import {
  DEPARTMENT_ID,
  DEPARTMENT_MARKER,
  REASON_MARKER,
  Run,
  agentCall,
  approveProblems,
  assertNoProblems,
  attendantForbidden,
  call,
  claimValues,
  declineProblems,
  need,
  object,
  signIn,
  string,
  strings,
  type Booking,
  type EndState,
  type Person,
} from "./lib.mts";
import { UUID_PATTERN } from "./private-values.mts";

const BOOK = "book_appointment";
const PASS = "issue_attendant_pass";

export interface Story {
  env: NodeJS.ProcessEnv;
  run: Run;
  wallet: WalletStore;
  gateway: string;
  walletAuth: string;
  agent: ReturnType<typeof agentCall>;
}

export async function loadStory(wallet: WalletStore): Promise<{
  story: Story;
  profiles: Record<string, unknown>;
  seed: Record<string, unknown>;
}> {
  const env = await readEnv(resolve(".scratch/dev/dev.env"));
  const run = new Run(resolve(".scratch/dev/forbidden-values.json"));
  const gateway = need(env, "SVAGRANT_GATEWAY_URL");
  const profiles = object(
    JSON.parse(
      await readFile(need(env, "SVAGRANT_ISSUER_PROFILES_FILE"), "utf8"),
    ),
  );
  const seed = object(
    JSON.parse(await readFile(".scratch/dev/seed.json", "utf8")),
  );
  return {
    story: {
      env,
      run,
      wallet,
      gateway,
      walletAuth: need(env, "SVAGRANT_WALLET_AUTH_URL"),
      agent: agentCall(run, env, gateway),
    },
    profiles,
    seed,
  };
}

// credential_type is public catalog metadata the agent legitimately sees.
export function profileClaims(profiles: Record<string, unknown>, who: string) {
  return claimValues({ ...object(profiles[who]), credential_type: undefined });
}

async function withPool<T>(
  url: string,
  work: (pool: pg.Pool) => Promise<T>,
): Promise<T> {
  // Trusted citizen harness only; the agent never receives database configuration.
  const pool = new pg.Pool({
    connectionString: url.replace(/^postgresql\+psycopg:/, "postgresql:"),
  });
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

async function poll(
  limitMs: number,
  attempt: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  do {
    if (await attempt()) return true;
    await setTimeout(200);
  } while (Date.now() < deadline);
  return false;
}

export interface Meera {
  person: Person;
  workflowId: string;
  operationRef: string;
  booking: Booking;
}

export async function provisionCredential(
  story: Story,
  person: Person,
): Promise<void> {
  const { run, wallet, walletAuth, env } = story;
  await call(
    run,
    `${person.profile} credential reauthentication`,
    walletAuth,
    "/v1/sessions/reauth",
    204,
    {
      body: { password: person.password },
      headers: person.walletHeaders,
    },
  );
  const offer = (
    await call(
      run,
      `${person.profile} credential offer`,
      walletAuth,
      "/v1/credential-offers",
      201,
      {
        body: {},
        headers: person.walletHeaders,
      },
    )
  ).body;
  run.step = `${person.profile} wallet credential`;
  await requestCredential(wallet, person.profile, {
    url: need(env, "SVAGRANT_ISSUER_URL"),
    identifier: "https://issuer.synthetic.test",
    preAuthorizedCode: string(offer, "pre_authorized_code"),
  });
}

// Wallet credential, workflow, delegation, consent, verified presentation, the
// private intent, operation approval and execution for the workflow owner.
export async function meeraBooking(
  story: Story,
  seed: Record<string, unknown>,
  claims: string[],
  taraClaims: string[] | undefined,
  attachedWorkflow?: string,
): Promise<Meera> {
  const { env, run, wallet, gateway, walletAuth, agent } = story;
  const password = need(env, "SVAGRANT_MEERA_PASSWORD");
  const hospitalUrl = need(env, "SVAGRANT_HOSPITAL_URL");
  run.forbidden = claims;
  run.step = "wallet profile";
  await wallet.createProfile("meera", password);
  await wallet.unlock("meera", password);
  const workflow = attachedWorkflow
    ? (
        await agent(
          "existing agent workflow",
          `/api/v1/workflows/${attachedWorkflow}`,
          200,
        )
      ).body
    : (
        await agent("workflow creation", "/api/v1/workflows", 201, {
          subject_ref: string(seed, "subject_ref"),
          service_id: "demo-hospital",
          operation: BOOK,
        })
      ).body;
  const workflowId = string(workflow, "workflow_id");
  await run.start({
    workflow_id: workflowId,
    claims,
    ...(taraClaims ? { tara: { claims: taraClaims } } : {}),
  });
  const operations = workflow.operations;
  if (!Array.isArray(operations) || operations.length !== 1) throw new Error();
  const operationRef = string(object(operations[0]), "operation_ref");
  let delegationId: string;
  if (attachedWorkflow) {
    delegationId = await withPool(
      need(env, "DATABASE_URL_GATEWAY"),
      async (database) => {
        const result = await database.query<{ grant_id: string }>(
          "SELECT id AS grant_id FROM delegation_grants WHERE workflow_id = $1 AND grant_type = 'WORKFLOW_DELEGATION' AND state = 'PROPOSED'",
          [workflowId],
        );
        if (result.rows.length !== 1) throw new Error();
        return result.rows[0]!.grant_id;
      },
    );
  } else
    delegationId = string(
      (
        await agent("delegation request", "/api/v1/delegations/request", 201, {
          workflow_id: workflowId,
          operation: BOOK,
          purpose: "patient_registration",
        })
      ).body,
      "grant_id",
    );
  const person = await signIn(run, env, "meera", password);
  await provisionCredential(story, person);
  await call(
    run,
    "delegation approval",
    gateway,
    `/api/v1/citizen/delegations/${delegationId}/approve`,
    200,
    { body: {}, headers: person.citizenHeaders },
  );
  run.say("delegation approved");

  // The private intent: the agent only learns where the form is; the citizen
  // fetches the form token and writes department, slot and reason to the hospital.
  if (!attachedWorkflow) {
    const link = (
      await agent(
        "private input link",
        `/api/v1/workflows/${workflowId}/private-input-link?operation=${BOOK}`,
        200,
      )
    ).body;
    if (string(link, "input_url") !== new URL("/intents", hospitalUrl).href)
      throw new Error();
  }
  const input = (
    await call(
      run,
      "intent input token",
      gateway,
      `/api/v1/citizen/workflows/${workflowId}/intent-input`,
      200,
      { body: { operation: BOOK }, headers: person.citizenHeaders },
    )
  ).body;
  const inputToken = string(input, "input_token");
  await run.capture({ input_token: inputToken });
  const bearer = { authorization: `Bearer ${inputToken}` };
  const slots = strings(
    (
      await call(run, "free slots", hospitalUrl, "/intents/slots", 200, {
        headers: bearer,
      })
    ).body.slots,
  );
  const slot = slots[0];
  if (!slot) throw new Error();
  await run.capture({ markers: [DEPARTMENT_MARKER, REASON_MARKER, slot] });
  await call(run, "private intent", hospitalUrl, "/intents", 200, {
    body: { department: DEPARTMENT_ID, slot, reason: REASON_MARKER },
    headers: bearer,
  });
  run.say("private intent saved");

  let matching: Record<string, unknown> | undefined;
  const consentRequest = attachedWorkflow
    ? undefined
    : string(
        (
          await agent("consent request", "/api/v1/consents/request", 201, {
            workflow_id: workflowId,
            operation: BOOK,
          })
        ).body,
        "request_id",
      );
  await poll(attachedWorkflow ? 30000 : 0, async () => {
    const pending = (
      await call(
        run,
        "pending consent",
        walletAuth,
        "/v1/consents/pending",
        200,
        {
          headers: person.walletHeaders,
        },
      )
    ).body;
    if (!Array.isArray(pending.items)) throw new Error();
    matching = pending.items
      .map(object)
      .find(
        (item) =>
          item.workflow_id === workflowId &&
          (!consentRequest || item.request_id === consentRequest),
      );
    return matching !== undefined;
  });
  if (!matching) throw new Error();
  const challengeRef = string(matching, "verifier_challenge_ref");
  await run.capture({ challenge_ref: challengeRef });
  const required = strings(matching.requested_claims);
  if (
    JSON.stringify([...required].sort()) !==
    JSON.stringify(["date_of_birth", "full_name"])
  )
    throw new Error();
  const approved = await approveConsent(
    story,
    person,
    string(matching, "request_id"),
    required,
  );
  const nonce = string(approved, "nonce");
  if (string(approved, "challenge_ref") !== challengeRef) throw new Error();
  await run.capture({ nonce, challenge_ref: challengeRef });
  run.step = "wallet presentation";
  const verified = await sendPresentation(
    await buildPresentation(wallet, "meera", {
      approvedClaims: required,
      audience: string(approved, "audience"),
      nonce,
    }),
    "demo-hospital",
    { "demo-hospital": `${hospitalUrl}/verifications/presentations` },
    challengeRef,
  );
  if (verified.status !== 200 || verified.result !== "VERIFIED")
    throw new Error();
  run.step = "hospital private binding";
  const subjectRef = await withPool(
    need(env, "DATABASE_URL_HOSPITAL"),
    async (hospital) => {
      const result = await hospital.query<{ service_subject_ref: unknown }>(
        "SELECT service_subject_ref FROM hospital_receipts WHERE workflow_id = $1 AND result = 'VERIFIED'",
        [workflowId],
      );
      const value = result.rows[0]?.service_subject_ref;
      if (
        result.rows.length !== 1 ||
        typeof value !== "string" ||
        !UUID_PATTERN.test(value)
      )
        throw new Error();
      return value;
    },
  );
  await run.capture({ service_subject_ref: subjectRef });
  run.say("owner verified");
  if (
    !(await poll(15000, async () => {
      const state = (
        await agent(
          "verification state",
          `/api/v1/workflows/${workflowId}`,
          200,
        )
      ).body;
      return state.state === "AWAITING_OPERATION_APPROVAL";
    }))
  )
    throw new Error();
  if (!attachedWorkflow) {
    const request = (
      await agent(
        "operation authorization request",
        "/api/v1/operations/request-authorization",
        200,
        { workflow_id: workflowId, operation: BOOK },
      )
    ).body;
    if (
      string(request, "operation_ref") !== operationRef ||
      string(request, "state") !== "AWAITING_OPERATION_APPROVAL"
    )
      throw new Error();
  }
  await call(
    run,
    "operation approval",
    gateway,
    `/api/v1/citizen/operations/${operationRef}/approve`,
    200,
    { body: {}, headers: person.citizenHeaders },
  );
  if (attachedWorkflow) {
    if (
      !(await poll(60000, async () => {
        const state = (
          await agent(
            "agent execution state",
            `/api/v1/workflows/${workflowId}`,
            200,
          )
        ).body;
        return state.state === "COMPLETED";
      }))
    )
      throw new Error();
  } else {
    const executeBody = { workflow_id: workflowId, operation: BOOK };
    const execution = (
      await agent(
        "operation execution",
        "/api/v1/operations/execute",
        200,
        executeBody,
      )
    ).body;
    if (execution.state !== "SUCCEEDED") throw new Error();
    const repeat = (
      await agent(
        "single-use rejection",
        "/api/v1/operations/execute",
        409,
        executeBody,
      )
    ).body;
    if (object(repeat.error).code !== "GRANT_CONSUMED") throw new Error();
  }
  run.step = "hospital booking read-back";
  const booking = await hospitalBooking(env, workflowId);
  if (!booking || booking.status !== "SUCCEEDED" || booking.slot !== slot)
    throw new Error();
  run.say("owner booked");
  return { person, workflowId, operationRef, booking };
}

export async function approveConsent(
  story: Story,
  person: Person,
  requestId: string,
  claims: string[],
): Promise<Record<string, unknown>> {
  const { run, walletAuth } = story;
  await call(
    run,
    `${person.profile} wallet reauthentication`,
    walletAuth,
    "/v1/sessions/reauth",
    204,
    { body: { password: person.password }, headers: person.walletHeaders },
  );
  return (
    await call(
      run,
      `${person.profile} consent approval`,
      walletAuth,
      `/v1/consents/${requestId}/decision`,
      200,
      {
        body: { decision: "APPROVED", approved_claims: claims },
        headers: person.walletHeaders,
      },
    )
  ).body;
}

async function hospitalBooking(
  env: NodeJS.ProcessEnv,
  workflowId: string,
): Promise<Booking | undefined> {
  return withPool(need(env, "DATABASE_URL_HOSPITAL"), async (hospital) => {
    const result = await hospital.query<{
      status: string;
      slot: string | null;
      service_result_ref: string | null;
    }>(
      "SELECT status, slot, service_result_ref FROM hospital_bookings WHERE workflow_id = $1",
      [workflowId],
    );
    const row = result.rows[0];
    if (result.rows.length !== 1 || !row?.slot || !row.service_result_ref)
      return undefined;
    return {
      status: row.status,
      slot: row.slot,
      serviceResultRef: row.service_result_ref,
    };
  });
}

async function attendantRows(env: NodeJS.ProcessEnv, workflowId: string) {
  return withPool(need(env, "DATABASE_URL_ATTENDANT"), async (attendant) => {
    const count = async (sql: string): Promise<number> =>
      Number(
        (await attendant.query<{ n: string }>(sql, [workflowId])).rows[0]?.n,
      );
    return {
      passes: await count(
        "SELECT count(*) AS n FROM attendant_passes WHERE workflow_id = $1",
      ),
      verified: await count(
        "SELECT count(*) AS n FROM attendant_receipts WHERE workflow_id = $1 AND result = 'VERIFIED'",
      ),
    };
  });
}

// The attendant stores references only: no claim, no marker, nothing of the booking.
async function scanAttendantDatabase(story: Story): Promise<void> {
  const { env, run } = story;
  if (!run.record) throw new Error();
  const forbidden = attendantForbidden(run.record);
  await withPool(need(env, "DATABASE_URL_ATTENDANT"), async (attendant) => {
    for (const table of [
      "attendant_bindings",
      "attendant_receipts",
      "attendant_links",
      "attendant_passes",
      "attendant_operations",
    ]) {
      const rows = await attendant.query<Record<string, unknown>>(
        `SELECT * FROM ${table}`,
      );
      scanRows(rows.rows, forbidden);
    }
  });
}

async function workflowView(story: Story, workflowId: string) {
  const body = (
    await story.agent("workflow state", `/api/v1/workflows/${workflowId}`, 200)
  ).body;
  const operations = Array.isArray(body.operations)
    ? body.operations.map(object)
    : [];
  return {
    state: string(body, "state"),
    operationStates: Object.fromEntries(
      operations.map((item) => [
        string(item, "operation"),
        string(item, "state"),
      ]),
    ),
  };
}

// Tara's branch after Meera's booking. Approve: the attendant pass is issued.
// Decline: Tara rejects her consent and declines; Meera's booking is untouched.
export async function taraBranch(
  story: Story,
  meera: Meera,
  mode: "approve" | "decline",
): Promise<void> {
  const { env, run, wallet, gateway, walletAuth, agent } = story;
  const { workflowId } = meera;
  const attendantUrl = need(env, "SVAGRANT_ATTENDANT_URL");
  const taraPassword = need(env, "SVAGRANT_TARA_PASSWORD");
  const invitation = (
    await agent(
      "invitation request",
      `/api/v1/workflows/${workflowId}/invitations`,
      201,
      { service_id: "demo-attendant", operation: PASS },
    )
  ).body;
  if ("token" in invitation) throw new Error();
  const decision = (
    await call(
      run,
      "invitation approval",
      gateway,
      `/api/v1/citizen/invitations/${string(invitation, "invitation_id")}/decision`,
      200,
      { body: { decision: "APPROVED" }, headers: meera.person.citizenHeaders },
    )
  ).body;
  const token = string(decision, "token");
  await run.capture({ invitation_token: token });
  // An invitation grants nothing: no execution and no consent before Tara acts (CONS-09).
  const attendant = { workflow_id: workflowId, operation: PASS };
  await agent(
    "execution before acceptance",
    "/api/v1/operations/execute",
    "refused",
    attendant,
  );
  await agent(
    "consent before acceptance",
    "/api/v1/consents/request",
    "refused",
    attendant,
  );
  run.say("invitation approved, nothing granted");

  // Tara signs in as herself, with her own wallet profile and password.
  wallet.lock();
  await wallet.createProfile("tara", taraPassword);
  await wallet.unlock("tara", taraPassword);
  const tara = await signIn(run, env, "tara", taraPassword);
  await provisionCredential(story, tara);
  const accepted = (
    await call(
      run,
      "invitation acceptance",
      gateway,
      "/api/v1/citizen/invitations/accept",
      200,
      { body: { token }, headers: tara.citizenHeaders },
    )
  ).body;
  const taraOperation = string(accepted, "operation_ref");
  if (string(accepted, "workflow_id") !== workflowId) throw new Error();
  const delegation = (
    await agent(
      "attendant delegation request",
      "/api/v1/delegations/request",
      201,
      {
        ...attendant,
        purpose: "attendant_registration",
      },
    )
  ).body;
  await call(
    run,
    "attendant delegation approval",
    gateway,
    `/api/v1/citizen/delegations/${string(delegation, "grant_id")}/approve`,
    200,
    { body: {}, headers: tara.citizenHeaders },
  );
  const consent = (
    await agent(
      "attendant consent request",
      "/api/v1/consents/request",
      201,
      attendant,
    )
  ).body;
  const requestId = string(consent, "request_id");
  const pending = (
    await call(
      run,
      "attendant pending consent",
      walletAuth,
      "/v1/consents/pending",
      200,
      {
        headers: tara.walletHeaders,
      },
    )
  ).body;
  if (!Array.isArray(pending.items)) throw new Error();
  const matching = pending.items
    .map(object)
    .find(
      (item) =>
        item.workflow_id === workflowId && item.request_id === requestId,
    );
  if (!matching) throw new Error();
  const challengeRef = string(matching, "verifier_challenge_ref");
  await run.captureTara({ challenge_ref: challengeRef });
  const claims = strings(matching.requested_claims);
  if (
    JSON.stringify([...claims].sort()) !==
    JSON.stringify(["age_over_18", "full_name"])
  )
    throw new Error();
  run.say("invited person sees her own consent request");

  if (mode === "decline") {
    await call(
      run,
      "attendant consent rejection",
      walletAuth,
      `/v1/consents/${requestId}/decision`,
      200,
      {
        body: { decision: "REJECTED", approved_claims: [] },
        headers: tara.walletHeaders,
      },
    );
    // A rejection alone leaves the branch waiting; declining is the explicit step.
    if ((await workflowView(story, workflowId)).state !== "AWAITING_CONSENT")
      throw new Error();
    await call(
      run,
      "attendant decline",
      gateway,
      `/api/v1/citizen/operations/${taraOperation}/decline`,
      200,
      { body: {}, headers: tara.citizenHeaders },
    );
    run.say("invited person declined");
    const executed = await agent(
      "declined execution refused",
      "/api/v1/operations/execute",
      "refused",
      attendant,
    );
    const view = await workflowView(story, workflowId);
    const rows = await attendantRows(env, workflowId);
    const owned = await call(
      run,
      "owner reads limited status",
      gateway,
      `/api/v1/citizen/workflows/${workflowId}`,
      200,
      { headers: meera.person.citizenHeaders, watch: "owner" },
    );
    if ("consents" in owned.body || "consent" in owned.body) throw new Error();
    const end: EndState = {
      workflowState: view.state,
      operationStates: view.operationStates,
      booking: await hospitalBooking(env, workflowId),
      passCount: rows.passes,
      verifiedAttendantReceipts: rows.verified,
      taraExecuteStatus: executed.response.status,
    };
    assertNoProblems(declineProblems(meera.booking, end));
    await scanAttendantDatabase(story);
    return;
  }

  const approved = await approveConsent(story, tara, requestId, claims);
  const nonce = string(approved, "nonce");
  if (string(approved, "challenge_ref") !== challengeRef) throw new Error();
  await run.captureTara({ nonce });
  run.step = "attendant presentation";
  const verified = await sendPresentation(
    await buildPresentation(wallet, "tara", {
      approvedClaims: claims,
      audience: string(approved, "audience"),
      nonce,
    }),
    "demo-attendant",
    { "demo-attendant": `${attendantUrl}/verifications/presentations` },
    challengeRef,
  );
  if (verified.status !== 200 || verified.result !== "VERIFIED")
    throw new Error();
  run.step = "attendant private binding";
  const subjectRef = await withPool(
    need(env, "DATABASE_URL_ATTENDANT"),
    async (database) => {
      const result = await database.query<{ service_subject_ref: unknown }>(
        "SELECT service_subject_ref FROM attendant_receipts WHERE workflow_id = $1 AND result = 'VERIFIED'",
        [workflowId],
      );
      const value = result.rows[0]?.service_subject_ref;
      if (
        result.rows.length !== 1 ||
        typeof value !== "string" ||
        !UUID_PATTERN.test(value)
      )
        throw new Error();
      return value;
    },
  );
  await run.captureTara({ service_subject_ref: subjectRef });
  if (
    !(await poll(15000, async () => {
      const state = (await workflowView(story, workflowId)).state;
      return state === "AWAITING_OPERATION_APPROVAL";
    }))
  )
    throw new Error();
  const authorization = (
    await agent(
      "attendant authorization request",
      "/api/v1/operations/request-authorization",
      200,
      attendant,
    )
  ).body;
  if (string(authorization, "operation_ref") !== taraOperation)
    throw new Error();
  await call(
    run,
    "attendant operation approval",
    gateway,
    `/api/v1/citizen/operations/${taraOperation}/approve`,
    200,
    { body: {}, headers: tara.citizenHeaders },
  );
  const execution = (
    await agent(
      "attendant execution",
      "/api/v1/operations/execute",
      200,
      attendant,
    )
  ).body;
  if (execution.state !== "SUCCEEDED") throw new Error();
  const view = await workflowView(story, workflowId);
  const rows = await attendantRows(env, workflowId);
  assertNoProblems(
    approveProblems(meera.booking, {
      workflowState: view.state,
      operationStates: view.operationStates,
      booking: await hospitalBooking(env, workflowId),
      passCount: rows.passes,
      verifiedAttendantReceipts: rows.verified,
      taraExecuteStatus: undefined,
    }),
  );
  await scanAttendantDatabase(story);
}

async function main(): Promise<void> {
  const mode = process.argv.includes("--decline") ? "decline" : "approve";
  const wallet = new WalletStore({
    indexedDB,
    databaseName: `svagrant-story-${randomUUID()}`,
  });
  let step = "configuration";
  let story: Story | undefined;
  try {
    const loaded = await loadStory(wallet);
    story = loaded.story;
    const claims = profileClaims(loaded.profiles, "meera");
    const taraClaims = profileClaims(loaded.profiles, "tara");
    const meera = await meeraBooking(story, loaded.seed, claims, taraClaims);
    await taraBranch(story, meera, mode);
    story.run.finish();
    const final = (await workflowView(story, meera.workflowId)).state;
    story.run.say(final);
    if (final !== (mode === "decline" ? "PARTIALLY_COMPLETED" : "COMPLETED"))
      throw new Error();
  } catch {
    step = story?.run.step ?? step;
    console.error(`Story check failed: ${step}`);
    process.exitCode = 1;
  } finally {
    await wallet.close();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
