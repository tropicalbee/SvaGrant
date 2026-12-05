import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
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
import { scanTranscript, type AgentResponse } from "./leak.mts";
import {
  recordForbidden,
  privateValues,
  UUID_PATTERN,
  type PrivateRecord,
} from "./private-values.mts";

type ObjectBody = Record<string, unknown>;
function object(value: unknown): ObjectBody {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error();
  return value as ObjectBody;
}
function string(body: ObjectBody, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || !value) throw new Error();
  return value;
}
function strings(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item): item is string => typeof item === "string")
  )
    throw new Error();
  return value;
}
function claimValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object")
    return Object.values(value).flatMap(claimValues);
  return [];
}

let step = "configuration";
const wallet = new WalletStore({
  indexedDB,
  databaseName: `svagrant-e2e-${randomUUID()}`,
});
const transcript: AgentResponse[] = [];
let forbidden: string[] = [];
try {
  const args = process.argv.slice(2);
  const attachedWorkflow =
    args.length === 2 && args[0] === "--workflow" && UUID_PATTERN.test(args[1]!)
      ? args[1]
      : undefined;
  if (args.length && !attachedWorkflow) throw new Error();
  const env = await readEnv(resolve(".scratch/dev/dev.env"));
  const gateway = env.SVAGRANT_GATEWAY_URL!;
  const walletAuth = env.SVAGRANT_WALLET_AUTH_URL!;
  const password = env.SVAGRANT_MEERA_PASSWORD!;
  const seed = object(
    JSON.parse(await readFile(".scratch/dev/seed.json", "utf8")),
  );
  const profiles = object(
    JSON.parse(await readFile(env.SVAGRANT_ISSUER_PROFILES_FILE!, "utf8")),
  );
  const forbiddenFile = resolve(".scratch/dev/forbidden-values.json");
  // credential_type is public catalog metadata the agent legitimately sees.
  forbidden = claimValues({
    ...(profiles.meera as object),
    credential_type: undefined,
  });
  async function call(
    label: string,
    origin: string,
    path: string,
    expected: number,
    body?: unknown,
    headers: Record<string, string> = {},
    agent = false,
  ): Promise<{ body: ObjectBody; response: Response }> {
    step = label;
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
    if (agent) {
      transcript.push({
        body: text,
        headers: Object.fromEntries(response.headers),
      });
      scanTranscript(transcript, forbidden);
    }
    if (response.status !== expected) throw new Error();
    return { body: text ? object(JSON.parse(text)) : {}, response };
  }
  const agentHeaders = { authorization: `Bearer ${env.SVAGRANT_AGENT_TOKEN}` };
  const agent = (
    label: string,
    path: string,
    expected: number,
    body?: unknown,
  ) =>
    call(
      label,
      gateway,
      path,
      expected,
      body,
      {
        ...agentHeaders,
        ...(body === undefined ? {} : { "Idempotency-Key": randomUUID() }),
      },
      true,
    );

  step = "wallet credential";
  await wallet.createProfile("meera", password);
  await wallet.unlock("meera", password);
  await requestCredential(wallet, "meera", { url: env.SVAGRANT_ISSUER_URL! });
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
          operation: "book_appointment",
        })
      ).body;
  const workflowId = string(workflow, "workflow_id");
  let privateRecord: PrivateRecord = {
    workflow_id: workflowId,
    claims: forbidden,
  };
  async function capture(
    added: Partial<Omit<PrivateRecord, "workflow_id">>,
  ): Promise<void> {
    privateRecord = await recordForbidden(
      forbiddenFile,
      privateRecord,
      added,
      transcript,
    );
    forbidden = privateValues(privateRecord, false);
  }
  await capture({});
  const operations = workflow.operations;
  if (!Array.isArray(operations) || operations.length !== 1) throw new Error();
  const operationRef = string(object(operations[0]), "operation_ref");
  let delegation: ObjectBody;
  if (attachedWorkflow) {
    // Trusted citizen harness only; never pass database configuration to the agent.
    const database = new pg.Pool({
      connectionString: env.DATABASE_URL_GATEWAY?.replace(
        /^postgresql\+psycopg:/,
        "postgresql:",
      ),
    });
    try {
      const result = await database.query<{ grant_id: string }>(
        "SELECT id AS grant_id FROM delegation_grants WHERE workflow_id = $1 AND grant_type = 'WORKFLOW_DELEGATION' AND state = 'PROPOSED'",
        [workflowId],
      );
      if (result.rows.length !== 1) throw new Error();
      delegation = result.rows[0]!;
    } finally {
      await database.end();
    }
  } else
    delegation = (
      await agent("delegation request", "/api/v1/delegations/request", 201, {
        workflow_id: workflowId,
        operation: "book_appointment",
        purpose: "patient_registration",
      })
    ).body;
  const session = (
    await call("wallet login", walletAuth, "/v1/sessions", 201, {
      profileId: "meera",
      password,
    })
  ).body;
  const walletHeaders = { authorization: `Bearer ${string(session, "token")}` };
  const assertion = (
    await call(
      "citizen assertion",
      walletAuth,
      "/v1/gateway-assertions",
      200,
      {},
      walletHeaders,
    )
  ).body;
  const citizen = await call(
    "citizen session",
    gateway,
    "/api/v1/citizen-sessions",
    201,
    { assertion: string(assertion, "assertion") },
  );
  const cookie = citizen.response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie?.startsWith("__Host-svagrant_session=")) throw new Error();
  const citizenHeaders = {
    cookie,
    "X-CSRF-Token": string(citizen.body, "csrf_token"),
  };
  await call(
    "delegation approval",
    gateway,
    `/api/v1/citizen/delegations/${string(delegation, "grant_id")}/approve`,
    200,
    {},
    citizenHeaders,
  );
  const consent = attachedWorkflow
    ? undefined
    : (
        await agent("consent request", "/api/v1/consents/request", 201, {
          workflow_id: workflowId,
          operation: "book_appointment",
        })
      ).body;
  let matching: ObjectBody | undefined;
  const consentDeadline = Date.now() + 30000;
  do {
    const pending = (
      await call(
        "pending consent",
        walletAuth,
        "/v1/consents/pending",
        200,
        undefined,
        walletHeaders,
      )
    ).body;
    if (!Array.isArray(pending.items)) throw new Error();
    matching = pending.items
      .map(object)
      .find(
        (item) =>
          item.workflow_id === workflowId &&
          (!consent || item.request_id === consent.request_id),
      );
    if (matching || !attachedWorkflow) break;
    await setTimeout(200);
  } while (Date.now() < consentDeadline);
  if (!matching) throw new Error();
  const consentId = string(matching, "request_id");
  const challengeRef = string(matching, "verifier_challenge_ref");
  await capture({ challenge_ref: challengeRef });
  const claims = strings(matching.requested_claims);
  if (
    JSON.stringify([...claims].sort()) !==
    JSON.stringify(["date_of_birth", "full_name"])
  )
    throw new Error();
  await call(
    "wallet reauthentication",
    walletAuth,
    "/v1/sessions/reauth",
    204,
    { password },
    walletHeaders,
  );
  const approved = (
    await call(
      "consent approval",
      walletAuth,
      `/v1/consents/${consentId}/decision`,
      200,
      { decision: "APPROVED", approved_claims: claims },
      walletHeaders,
    )
  ).body;
  const nonce = string(approved, "nonce");
  if (string(approved, "challenge_ref") !== challengeRef) throw new Error();
  await capture({ nonce, challenge_ref: challengeRef });
  step = "wallet presentation";
  const presentation = await buildPresentation(wallet, "meera", {
    approvedClaims: claims,
    audience: string(approved, "audience"),
    nonce,
  });
  const verified = await sendPresentation(
    presentation,
    "demo-hospital",
    {
      "demo-hospital": `${env.SVAGRANT_HOSPITAL_URL}/verifications/presentations`,
    },
    challengeRef,
  );
  if (verified.status !== 200 || verified.result !== "VERIFIED")
    throw new Error();
  step = "hospital private binding";
  const hospital = new pg.Pool({ connectionString: env.DATABASE_URL_HOSPITAL });
  try {
    const result = await hospital.query<{ service_subject_ref: unknown }>(
      "SELECT service_subject_ref FROM hospital_receipts WHERE workflow_id = $1 AND result = 'VERIFIED'",
      [workflowId],
    );
    const subjectRef = result.rows[0]?.service_subject_ref;
    if (
      result.rows.length !== 1 ||
      typeof subjectRef !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        subjectRef,
      )
    )
      throw new Error();
    await capture({ service_subject_ref: subjectRef });
  } finally {
    await hospital.end();
  }
  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    const state = (
      await agent("verification state", `/api/v1/workflows/${workflowId}`, 200)
    ).body;
    if (state.state === "AWAITING_OPERATION_APPROVAL") {
      ready = true;
      break;
    }
    await setTimeout(200);
  }
  if (!ready) throw new Error();
  await call(
    "operation approval",
    gateway,
    `/api/v1/citizen/operations/${operationRef}/approve`,
    200,
    {},
    citizenHeaders,
  );
  const executeBody = {
    workflow_id: workflowId,
    operation: "book_appointment",
  };
  if (attachedWorkflow) {
    const deadline = Date.now() + 60000;
    let completed = false;
    do {
      const state = (
        await agent(
          "agent execution state",
          `/api/v1/workflows/${workflowId}`,
          200,
        )
      ).body;
      if (state.state === "COMPLETED") {
        completed = true;
        break;
      }
      await setTimeout(200);
    } while (Date.now() < deadline);
    if (!completed) throw new Error();
  } else {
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
  privateValues(privateRecord);
  scanTranscript(transcript, forbidden);
} catch {
  console.error(`End-to-end check failed: ${step}`);
  process.exitCode = 1;
} finally {
  await wallet.close();
}
