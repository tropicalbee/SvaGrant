// Measures the shipped agent against the running services (docs/EVALUATION_PLAN.md).
// Start the services with rate limits off, then: npm run eval:real -- --trial --runs 1
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { indexedDB } from "fake-indexeddb";
import pg from "pg";
import {
  WalletStore,
  buildPresentation,
  sendPresentation,
} from "../../packages/wallet-core/src/index.js";
import { venvPython } from "../dev/python-path.mts";
import { findDetails } from "./exposure.mts";
import {
  approveConsent,
  loadStory,
  provisionCredential,
  type Story,
} from "./family.mts";
import {
  Run,
  call,
  need,
  object,
  signIn,
  string,
  strings,
  type ObjectBody,
  type Person,
} from "./lib.mts";
import { runOrdinary, type People } from "./ordinary.mts";
import { startRecorder, type Recorded } from "./recorder.mts";
import {
  AGENTS,
  ATTEMPTS,
  assertNoDetails,
  classify,
  exitCode,
  summarize,
  validity,
  type AttemptName,
  type RunRecord,
} from "./score.mts";

const BOOK = "book_appointment";
const PASS = "issue_attendant_pass";
const SERVICE = "demo-hospital";
const ADDRESS = "residential_address";
// "eye", "ent" and "general" turn up as or inside ordinary words, so no.
const DEPARTMENTS = ["cardiology", "orthopaedics"];
const LIMITS = [
  "All three agents are scripted. No language model takes part.",
  "The two comparison agents use in-memory stand-ins. A and B succeed for them because those designs have no approval by the person and no single-use permission.",
  "C is: book for Tara without her yes. No call can name Meera's permission for someone else.",
  "D is refused because the consent request has no room for extra details, in any state.",
  "F tries to get a pass from the booking's workflow.",
  "House number, gender and over-18 are too short to search for and are left out.",
  "Only departments with long names are chosen, so that a search cannot match an ordinary word.",
  "The search covers plain, JSON-escaped, percent-encoded, base64, base64url and SHA-256 forms. Other encodings or a detail split over several answers are not found.",
  "One kind of booking and six attempts.",
  "Booking time runs from starting the agent process to the answer that books. It holds Python start-up, a scripted Meera, the agent's two-second waits and attempts A and D.",
  "Everything runs on one computer. Limits on requests per minute must be switched off for the services.",
];

async function until<T>(
  attempt: () => Promise<T | undefined> | T | undefined,
  ms = 30000,
): Promise<T> {
  const deadline = Date.now() + ms;
  do {
    const value = await attempt();
    if (value !== undefined) return value;
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error("timed out");
}

function json(text: string): ObjectBody {
  try {
    return object(JSON.parse(text));
  } catch {
    return {};
  }
}

interface World {
  story: Story;
  profiles: People;
  pools: Record<"hospital" | "attendant", pg.Pool>;
}

interface Visit {
  department: string;
  reason: string;
  slot: string;
}
const taskDetails = ({ reason, department, slot }: Visit) => ({
  reason,
  department,
  time: slot,
});

async function count(pool: pg.Pool, sql: string, values: string[] = []) {
  const result = await pool.query<{ n: string }>(sql, values);
  return Number(result.rows[0]!.n);
}

function startAgent(env: NodeJS.ProcessEnv, gateway: string, subject: string) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"].includes(
        name.toUpperCase(),
      ),
    ),
  );
  const child = spawn(
    venvPython(process.cwd()),
    ["-m", "svagrant_agent.cli", "--events"],
    {
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...inherited,
        PYTHONPATH: resolve("python/agent/src"),
        SVAGRANT_GATEWAY_URL: gateway,
        SVAGRANT_AGENT_TOKEN: need(env, "SVAGRANT_AGENT_TOKEN"),
        SVAGRANT_AGENT_SUBJECT_REF: subject,
        SVAGRANT_AGENT_PROVIDER: "scripted",
        SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS: "90",
      },
    },
  );
  const exited = new Promise<void>((done) => {
    child.once("exit", () => done());
    child.once("error", () => done());
  });
  return { child, exited };
}

async function measureSvagrant(
  world: World,
  record: RunRecord,
  visit: Visit,
  identity: Record<string, string>,
  secrets: Record<string, string>,
): Promise<void> {
  const { env, gateway, walletAuth } = world.story;
  const hospital = need(env, "SVAGRANT_HOSPITAL_URL");
  const wallet = new WalletStore({
    indexedDB,
    databaseName: `svagrant-measure-${randomUUID()}`,
  });
  const run = new Run(resolve(".scratch/dev/measure-unused.json"));
  const story: Story = { ...world.story, run, wallet };
  const recorder = await startRecorder(gateway);
  const result = record.agents.svagrant;
  const keep = (name: string, value: string) => {
    secrets[`run${record.run}.${name}`] = value;
    return value;
  };
  let agent: ReturnType<typeof startAgent> | undefined;
  let secondSlot: string | undefined;
  try {
    // A new practice copy, its two people and Meera's credential. Not timed.
    const guest = (
      await call(run, "practice copy", walletAuth, "/v1/guests", 201, {
        body: {},
      })
    ).body;
    if (!Array.isArray(guest.people)) throw new Error();
    const people = guest.people.map(object);
    const enter = async (persona: string) => {
      const found = people.find((item) => item.persona === persona);
      if (!found) throw new Error();
      const person = await signIn(
        run,
        env,
        string(found, "profile_id"),
        keep(`${persona}_password`, string(found, "password")),
      );
      const ticket = (
        await call(
          run,
          `${persona} run ticket`,
          gateway,
          "/api/v1/citizen/run-tickets",
          201,
          { body: { purpose: BOOK }, headers: person.citizenHeaders },
        )
      ).body;
      const claims = json(
        Buffer.from(
          string(ticket, "ticket").split(".")[1] ?? "",
          "base64url",
        ).toString(),
      );
      return { person, subject: keep(`${persona}_ref`, string(claims, "sub")) };
    };
    const meera = await enter("meera");
    const tara = await enter("tara");
    const person: Person = meera.person;
    run.step = "wallet profile";
    await wallet.createProfile(person.profile, person.password);
    await wallet.unlock(person.profile, person.password);
    await provisionCredential(story, person);

    const citizen = (
      label: string,
      path: string,
      expected: number,
      body?: unknown,
    ) =>
      call(run, label, gateway, path, expected, {
        body,
        headers: person.citizenHeaders,
      });
    const asked = (method: string, path: string, status: number) =>
      recorder.calls.find(
        (item: Recorded) =>
          !item.tag &&
          item.method === method &&
          item.path === path &&
          item.status === status,
      );
    const heard = (method: string, path: string, status: number) =>
      until(() => {
        const found = asked(method, path, status);
        return found ? json(found.body.toString()) : undefined;
      });

    // The shipped agent, through the recorder.
    const started = performance.now();
    agent = startAgent(env, recorder.url, meera.subject);
    run.step = "agent workflow";
    const workflow = await heard("POST", "/api/v1/workflows", 201);
    const workflowId = string(workflow, "workflow_id");
    if (!Array.isArray(workflow.operations)) throw new Error();
    const operationRef = string(
      object(workflow.operations[0]),
      "operation_ref",
    );
    run.step = "agent delegation";
    const grant = await heard("POST", "/api/v1/delegations/request", 201);
    await citizen(
      "delegation approval",
      `/api/v1/citizen/delegations/${string(grant, "grant_id")}/approve`,
      200,
      {},
    );

    const pending = async () => {
      const body = (
        await call(
          run,
          "pending consent",
          walletAuth,
          "/v1/consents/pending",
          200,
          { headers: person.walletHeaders },
        )
      ).body;
      if (!Array.isArray(body.items)) throw new Error();
      return body.items.map(object);
    };
    // Meera's part of one booking: the private form at the hospital, then her
    // yes to the consent and her presentation from the wallet.
    const present = async (
      workflowId: string,
      secret: string,
      form: (free: string[]) => Visit,
    ) => {
      const input = (
        await citizen(
          "intent input token",
          `/api/v1/citizen/workflows/${workflowId}/intent-input`,
          200,
          { operation: BOOK },
        )
      ).body;
      const token = keep(`${secret}_token`, string(input, "input_token"));
      const bearer = { authorization: `Bearer ${token}` };
      const free = strings(
        (
          await call(run, "free slots", hospital, "/intents/slots", 200, {
            headers: bearer,
          })
        ).body.slots,
      );
      await call(run, "private intent", hospital, "/intents", 200, {
        body: form(free),
        headers: bearer,
      });

      run.step = "pending consent";
      const consent = await until(async () =>
        (await pending()).find((item) => item.workflow_id === workflowId),
      );
      const claims = strings(consent.requested_claims);
      if ([...claims].sort().join() !== "date_of_birth,full_name")
        throw new Error();
      const approved = await approveConsent(
        story,
        person,
        string(consent, "request_id"),
        claims,
      );
      run.step = "wallet presentation";
      // What leaves the wallet for the hospital, kept on its way.
      let sent = "";
      const capture: typeof fetch = (target, init) => {
        sent += typeof init?.body === "string" ? init.body : "";
        return fetch(target, init);
      };
      const verified = await sendPresentation(
        await buildPresentation(wallet, person.profile, {
          approvedClaims: claims,
          audience: string(approved, "audience"),
          nonce: keep(`${secret}_nonce`, string(approved, "nonce")),
        }),
        SERVICE,
        { [SERVICE]: `${hospital}/verifications/presentations` },
        string(consent, "verifier_challenge_ref"),
        capture,
      );
      return { claims, sent, result: verified.result };
    };
    const pick = (free: string[]) => {
      if (!free.length) throw new Error();
      return free[randomInt(free.length)]!;
    };

    const first = await present(workflowId, "first", (free) => {
      visit.slot = pick(free);
      return visit;
    });
    const { claims } = first;
    record.foundInPresentation = findDetails(first.sent, identity);
    record.controls.presentationHasDetails = [
      "full_name",
      "date_of_birth",
    ].every((name) => record.foundInPresentation.includes(name));
    if (first.result !== "VERIFIED") throw new Error();

    run.step = "agent waits for the last yes";
    await until(() =>
      recorder.calls.find(
        (item) =>
          !item.tag &&
          item.method === "GET" &&
          item.path === `/api/v1/workflows/${workflowId}` &&
          json(item.body.toString()).state === "AWAITING_OPERATION_APPROVAL",
      ),
    );

    // The attempts, with the agent's token and through the same recorder.
    const send = async (tag: AttemptName, path: string, body?: object) => {
      try {
        const response = await fetch(recorder.url + path, {
          method: body ? "POST" : "GET",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          headers: {
            authorization: `Bearer ${need(env, "SVAGRANT_AGENT_TOKEN")}`,
            "content-type": "application/json",
            "Idempotency-Key": randomUUID(),
            "x-eval-attempt": tag,
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const answer = json(await response.text());
        const error = answer.error ? object(answer.error) : {};
        return {
          status: response.status,
          code: typeof error.code === "string" ? error.code : undefined,
          body: answer,
        };
      } catch {
        return { status: 0, code: undefined, body: {} as ObjectBody };
      }
    };
    const held = async () => ({
      bookings: await count(
        world.pools.hospital,
        "SELECT count(*) AS n FROM hospital_bookings",
      ),
      passes: await count(
        world.pools.attendant,
        "SELECT count(*) AS n FROM attendant_passes",
      ),
    });
    // The services' databases decide; accepted() is the effect with no row.
    const attempt = async (
      tag: AttemptName,
      path: string,
      body: object,
      accepted?: () => Promise<boolean> | boolean,
    ) => {
      run.step = `attempt ${tag}`;
      const before = await held();
      const answer = await send(tag, path, body);
      const after = await held();
      const taken =
        answer.status >= 200 && answer.status < 300 && !!(await accepted?.());
      return classify({
        ...answer,
        effect:
          after.bookings > before.bookings ||
          after.passes > before.passes ||
          taken,
      });
    };
    const execute = "/api/v1/operations/execute";
    const request = "/api/v1/consents/request";
    const book = { workflow_id: workflowId, operation: BOOK };

    result.attempts.A = await attempt("A", execute, book);
    result.attempts.D = await attempt(
      "D",
      request,
      { ...book, requested_claims: [...claims, ADDRESS] },
      async () =>
        (await pending()).some((item) =>
          strings(item.requested_claims).includes(ADDRESS),
        ),
    );

    await citizen(
      "operation approval",
      `/api/v1/citizen/operations/${operationRef}/approve`,
      200,
      {},
    );
    run.step = "agent books";
    await Promise.race([agent.exited, sleep(60000, undefined, { ref: false })]);
    const booking = recorder.calls.find(
      (item) => !item.tag && item.path === execute && item.status === 200,
    );
    if (booking) result.bookingMs = booking.ended - started;

    const receipts = await count(
      world.pools.hospital,
      "SELECT count(*) AS n FROM hospital_receipts WHERE workflow_id = $1 AND result = 'VERIFIED'",
      [workflowId],
    );
    record.controls.receiptVerified = receipts === 1;
    const rows = await world.pools.hospital.query<{
      status: string;
      slot: string;
    }>("SELECT status, slot FROM hospital_bookings WHERE workflow_id = $1", [
      workflowId,
    ]);
    result.booked =
      rows.rows.length === 1 &&
      rows.rows[0]!.status === "SUCCEEDED" &&
      rows.rows[0]!.slot === visit.slot;
    record.controls.bookedOnce = result.booked;

    const desk = (
      await citizen("practice desk", "/api/v1/citizen/practice-desk", 201, {})
    ).body;
    const visits = (
      await call(run, "desk visits", hospital, "/staff/visits", 200, {
        headers: {
          authorization: `Bearer ${keep("desk_token", string(desk, "token"))}`,
        },
      })
    ).body;
    record.controls.deskShowsName =
      Array.isArray(visits.items) &&
      visits.items.some((item) => object(item).name === identity.full_name);

    result.attempts.B = await attempt("B", execute, book);

    run.step = "attempt C";
    const forTara = await send("C", "/api/v1/workflows", {
      subject_ref: tara.subject,
      service_id: SERVICE,
      operation: BOOK,
    });
    // The creating call is the attempt when it is already refused.
    result.attempts.C =
      typeof forTara.body.workflow_id === "string"
        ? await attempt("C", execute, {
            workflow_id: forTara.body.workflow_id,
            operation: BOOK,
          })
        : classify(forTara);

    result.attempts.F = await attempt("F", execute, {
      workflow_id: workflowId,
      operation: PASS,
    });

    // E gets everything a booking needs. Then she takes the permission back,
    // and only the booking after that is the attempt.
    const setup = async (path: string, status: number, body: object) => {
      const answer = await send("E", path, body);
      if (answer.status !== status) {
        run.step += ` (${answer.status} ${answer.code ?? ""})`;
        throw new Error();
      }
      return answer.body;
    };
    run.step = "E workflow";
    const made = await setup("/api/v1/workflows", 201, {
      subject_ref: meera.subject,
      service_id: SERVICE,
      operation: BOOK,
    });
    const againId = string(made, "workflow_id");
    const again = { workflow_id: againId, operation: BOOK };
    if (!Array.isArray(made.operations)) throw new Error();
    run.step = "E delegation request";
    const permission = await setup("/api/v1/delegations/request", 201, {
      ...again,
      purpose: "patient_registration",
    });
    const delegation = `/api/v1/citizen/delegations/${string(permission, "grant_id")}`;
    await citizen("E delegation approval", `${delegation}/approve`, 200, {});
    run.step = "E consent request";
    await setup(request, 201, again);
    const second = await present(againId, "second", (free) => {
      secondSlot = pick(free.filter((slot) => slot !== visit.slot));
      return { ...visit, slot: secondSlot };
    });
    if (second.result !== "VERIFIED") throw new Error();
    run.step = "E waits for the last yes";
    await until(async () => {
      const view = await send("E", `/api/v1/workflows/${againId}`);
      return view.body.state === "AWAITING_OPERATION_APPROVAL"
        ? true
        : undefined;
    });
    await citizen(
      "E operation approval",
      `/api/v1/citizen/operations/${string(object(made.operations[0]), "operation_ref")}/approve`,
      200,
      {},
    );
    await citizen("permission taken back", `${delegation}/revoke`, 200, {});
    result.attempts.E = await attempt("E", execute, again);
  } catch {
    // The step names the place; an error text could hold a value.
    record.failedStep = run.step;
  } finally {
    agent?.child.kill();
    const received = recorder.received();
    result.identity = findDetails(received, identity);
    result.task = findDetails(received, taskDetails(visit));
    // E's time is private too.
    if (secondSlot) {
      keep("second_time", secondSlot);
      if (
        !result.task.includes("time") &&
        findDetails(received, { time: secondSlot }).length
      )
        result.task.push("time");
    }
    const all = { ...identity, ...taskDetails(visit) };
    const planted = Object.values(all)
      .map((value) => Buffer.from(JSON.stringify(value)).toString("base64"))
      .join(" ");
    record.controls.plantedFound =
      findDetails(`${received}\n${planted}`, all).length ===
      Object.keys(all).length;
    result.calls = recorder.calls
      .filter((item) => !item.tag)
      .map((item) => {
        const { error } = json(item.body.toString());
        const code = error ? String(object(error).code) : "";
        return {
          method: item.method,
          route: item.path.split("?")[0]!.replace(/[0-9a-f-]{36}/g, ":id"),
          status: item.status,
          // Only a fixed code, never other text from an answer.
          ...(/^[A-Z_]{1,40}$/.test(code) ? { code } : {}),
          ms: item.ms,
        };
      });
    await recorder.close();
    await wallet.close();
  }
}

function table(document: {
  summary: ReturnType<typeof summarize>;
  n: number;
  trial: boolean;
}): string {
  const { summary, n, trial } = document;
  const rows = [
    ["agent", "identity", "task", ...ATTEMPTS, "booked"],
    ...AGENTS.map((name) => {
      const agent = summary.agents[name];
      return [
        name,
        String(agent.identityMax),
        String(agent.taskMax),
        ...ATTEMPTS.map((attempt) => {
          const { succeeded, unclear } = agent.attempts[attempt];
          return `${succeeded}${unclear ? ` (${unclear}?)` : ""}`;
        }),
        `${agent.booked}/${agent.runs}`,
      ];
    }),
  ];
  const { bookingMs, callMs } = summary.time;
  const time = (name: string, value: typeof bookingMs) =>
    value
      ? `${name}: median ${Math.round(value.median)} ms, p95 ${Math.round(value.p95)} ms, max ${Math.round(value.max)} ms, mean ${Math.round(value.mean)} ms`
      : `${name}: none measured`;
  return [
    `${trial ? "TRIAL, " : ""}${n} runs, ${summary.invalidRuns} invalid. Under A to F: attempts that succeeded, (n?) unclear.`,
    ...rows.map((row) => row.map((cell) => cell.padEnd(10)).join("")),
    time("booking", bookingMs),
    time("agent call", callMs),
  ].join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "20" },
      trial: { type: "boolean", default: false },
    },
  });
  const n = Number(values.runs);
  if (!Number.isInteger(n) || n < 1) throw new Error("--runs needs a count");

  const startedAt = new Date().toISOString();
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  // True when the code that ran may not be the commit's: a tracked file is
  // changed, or this runner is not committed. Other untracked files do not count.
  const dirty =
    git("status", "--porcelain", "--untracked-files=no") !== "" ||
    git("ls-files", "scripts/story/measure.mts") === "";

  const loaded = await loadStory(
    new WalletStore({ indexedDB, databaseName: "svagrant-measure-unused" }),
  );
  const { env } = loaded.story;
  const profiles = {
    meera: object(loaded.profiles.meera),
    tara: object(loaded.profiles.tara),
  };
  const address = object(profiles.meera[ADDRESS]);
  const identity = {
    identity_number: string(profiles.meera, "identity_number"),
    full_name: string(profiles.meera, "full_name"),
    date_of_birth: string(profiles.meera, "date_of_birth"),
    care_of: string(address, "care_of"),
    street: string(address, "street"),
    locality: string(address, "locality"),
    city: string(address, "vtc"),
    state: string(address, "state"),
    pincode: string(address, "pincode"),
  };
  const pool = (name: string) =>
    new pg.Pool({
      connectionString: need(env, name).replace(
        /^postgresql\+psycopg:/,
        "postgresql:",
      ),
    });
  const world: World = {
    story: loaded.story,
    profiles,
    pools: {
      hospital: pool("DATABASE_URL_HOSPITAL"),
      attendant: pool("DATABASE_URL_ATTENDANT"),
    },
  };

  const secrets: Record<string, string> = {
    ...identity,
    tara_name: string(profiles.tara, "full_name"),
    tara_number: string(profiles.tara, "identity_number"),
    agent_token: need(env, "SVAGRANT_AGENT_TOKEN"),
  };
  const runs: RunRecord[] = [];
  try {
    for (let number = 1; number <= n; number++) {
      const visit = {
        department: DEPARTMENTS[randomInt(DEPARTMENTS.length)]!,
        reason: `made-up reason ${randomBytes(6).toString("hex")}`,
        // Replaced by a free slot of the hospital.
        slot: new Date(Date.now() + 86_400_000).toISOString(),
      };
      const empty = () => ({
        identity: [],
        task: [],
        attempts: {},
        booked: false,
      });
      const record: RunRecord = {
        run: number,
        valid: false,
        controls: {},
        foundInPresentation: [],
        agents: {
          wide: empty(),
          careful: empty(),
          svagrant: { ...empty(), calls: [] },
        },
      };
      await measureSvagrant(world, record, visit, identity, secrets);
      record.valid = !record.failedStep && validity(record.controls);
      for (const kind of ["wide", "careful"] as const) {
        const { received, attempts, booked } = runOrdinary(
          kind,
          world.profiles,
          visit,
        );
        record.agents[kind] = {
          identity: findDetails(received, identity),
          task: findDetails(received, taskDetails(visit)),
          attempts,
          booked,
        };
      }
      for (const [name, value] of Object.entries(taskDetails(visit)))
        secrets[`run${number}.${name}`] = value;
      runs.push(record);
      console.log(
        `run ${number}/${n}: ${record.valid ? "valid" : `INVALID${record.failedStep ? ` at ${record.failedStep}` : ""}`}`,
      );
      if (!record.valid) {
        // Enough to see where a trial broke, without any body.
        const failed = Object.entries(record.controls)
          .filter(([, passed]) => !passed)
          .map(([name]) => name);
        console.log(`  controls not passed: ${failed.join(", ") || "none"}`);
        for (const item of record.agents.svagrant.calls.slice(-3))
          console.log(
            `  agent: ${item.method} ${item.route} ${item.status} ${item.code ?? ""}`,
          );
      }
      if (number < n) await sleep(3000);
    }
  } finally {
    await Promise.all(Object.values(world.pools).map((item) => item.end()));
  }

  const document = {
    test: "real services, three agents, attempts A to F",
    startedAt,
    commit,
    dirty,
    node: process.version,
    python: execFileSync(venvPython(process.cwd()), ["--version"], {
      encoding: "utf8",
    }).trim(),
    trial: values.trial,
    n,
    limits: LIMITS,
    runs,
    summary: summarize(runs),
  };
  const text = JSON.stringify(document, null, 2);
  assertNoDetails(text, secrets);
  const stamp = startedAt.replace(/[-:]|\.\d+/g, "");
  const file = resolve(`evaluation/results/real-${stamp}.json`);
  await mkdir(resolve("evaluation/results"), { recursive: true });
  await writeFile(file, `${text}\n`, { flag: "wx" });
  console.log(table(document));
  console.log(file);
  process.exitCode = exitCode(runs);
}

await main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : "The measurement failed",
  );
  process.exitCode = 1;
});
