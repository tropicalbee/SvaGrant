// Kills a service or stops the database in the middle of a booking and checks
// what is left (crash-rules.mts). It starts and owns the five services, so none
// may be running: npm run test:crash -- --database <container> [--only 1,3]
import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
} from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { indexedDB } from "fake-indexeddb";
import pg from "pg";
import {
  WalletStore,
  buildPresentation,
  sendPresentation,
} from "../../packages/wallet-core/src/index.js";
import { venvPython } from "../dev/python-path.mts";
import { serviceDefinitions, withDefaults } from "../dev/up.mts";
import {
  cleanOutageAnswer,
  leaked,
  parseOptions,
  verdict,
  type Answer,
  type Claim,
  type Facts,
} from "./crash-rules.mts";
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
import { startRecorder } from "./recorder.mts";
import { assertNoDetails } from "./score.mts";

const BOOK = "book_appointment";
const SERVICE = "demo-hospital";
const LIMIT_MS = 5 * 60 * 1000;
const NAMES = [
  "issuer",
  "gateway",
  "wallet-auth",
  "hospital",
  "attendant",
] as const;
type Name = (typeof NAMES)[number];
const SCENARIOS: Record<number, string> = {
  1: "gateway killed after the hospital booked",
  2: "gateway killed before the call reached the hospital",
  3: "hospital killed as the call arrived",
  4: "hospital's answer lost",
  5: "database stopped while waiting for the last yes",
  6: "database stopped at the last yes",
  7: "all services killed while waiting for the last yes",
  8: "agent killed before it heard the answer",
};
// The documents promise one booking in every scenario: a recorded result settles
// it, or NOT_RECORDED frees the permission for a new key (ADR-047).
const EXPECTED_BOOKINGS = 1;

function json(text: string): ObjectBody {
  try {
    return object(JSON.parse(text));
  } catch {
    return {};
  }
}

function stateOf(body: string): string {
  const { state } = json(body);
  return typeof state === "string" ? state : "";
}

async function answer(
  url: string | URL,
  init: RequestInit = {},
): Promise<Answer & { headers: string }> {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    return {
      status: response.status,
      body: await response.text(),
      headers: JSON.stringify([...response.headers]),
    };
  } catch {
    return { status: 0, body: "", headers: "" };
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready) => server.listen(0, "localhost", ready));
  const { port } = server.address() as AddressInfo;
  await new Promise((closed) => server.close(closed));
  return port;
}

// The five services, as children of this process. Only these are ever killed.
function ownServices(env: NodeJS.ProcessEnv) {
  const definitions = serviceDefinitions(process.cwd(), env);
  const children = new Map<Name, ChildProcess>();
  const healthy = async (name: Name) => {
    const url =
      name === "hospital"
        ? `http://localhost:${need(env, "SVAGRANT_HOSPITAL_PORT")}`
        : definitions.find((item) => item.name === name)!.url;
    const reply = await answer(new URL("/healthz", url));
    return reply.status === 200;
  };
  const kill = async (name: Name) => {
    const child = children.get(name);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = once(child, "exit");
    child.kill("SIGKILL");
    await gone;
  };
  const start = async (name: Name) => {
    const definition = definitions.find((item) => item.name === name)!;
    // Kept, because a service that dies by itself says why only here.
    const log = openSync(resolve(`.scratch/crash-logs/${name}.log`), "a");
    const child = spawn(definition.executable, definition.args, {
      ...definition.options,
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    child.on("error", () => {});
    children.set(name, child);
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && child.exitCode === null) {
      if (await healthy(name)) return;
      await sleep(250);
    }
    throw new Error(`${name} did not become healthy`);
  };
  const down = async () => {
    const result: Name[] = [];
    for (const name of NAMES) if (!(await healthy(name))) result.push(name);
    return result;
  };
  return { healthy, kill, start, down };
}

interface Held {
  // "before": the call is not passed on. "after": the hospital has answered.
  when: "before" | "after";
  // Resolves to true when the answer may still go to the gateway.
  run: (hospital: Answer) => Promise<boolean>;
  done: (error?: unknown) => void;
}

// Stands before the hospital, to act at an exact moment of one execute call.
async function hospitalProxy(port: number, target: number) {
  let armed: Held | undefined;
  const server = createServer((incoming, outgoing) => {
    const held =
      incoming.method === "POST" && incoming.url === "/operations/execute"
        ? armed
        : undefined;
    if (held) armed = undefined;
    const act = async (hospital: Answer) => {
      try {
        const deliver = await held!.run(hospital);
        held!.done();
        return deliver;
      } catch (error) {
        held!.done(error);
        return false;
      }
    };
    if (held?.when === "before") {
      void act({ status: 0, body: "" }).then(() => incoming.socket.destroy());
      return;
    }
    const forward = request(
      {
        host: "localhost",
        port: target,
        method: incoming.method,
        path: incoming.url,
        headers: incoming.headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const body = Buffer.concat(chunks);
          const pass = () =>
            outgoing
              .writeHead(response.statusCode ?? 502, response.rawHeaders)
              .end(body);
          if (!held) return pass();
          void act({
            status: response.statusCode ?? 0,
            body: body.toString(),
          }).then((deliver) => (deliver ? pass() : incoming.socket.destroy()));
        });
      },
    );
    forward.on("error", () => incoming.socket.destroy());
    incoming.pipe(forward);
  });
  await new Promise<void>((ready, failed) => {
    server.once("error", failed);
    server.listen(port, "localhost", ready);
  });
  return {
    arm(when: Held["when"], run: Held["run"]) {
      return new Promise<void>((reached, failed) => {
        const timer = setTimeout(() => {
          if (armed === mine) armed = undefined;
          failed(new Error("the proxy was never reached"));
        }, 60000);
        const mine: Held = {
          when,
          run,
          done: (error) => {
            clearTimeout(timer);
            if (error) failed(new Error("the fault failed"));
            else reached();
          },
        };
        armed = mine;
      });
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

function ownDatabase(env: NodeJS.ProcessEnv, container: string) {
  let stopped = false;
  const docker = async (verb: "stop" | "start") => {
    await promisify(execFile)("docker", [verb, container], {
      windowsHide: true,
    });
  };
  // A new connection each time, so that none is open while the database stops.
  const query = async <T extends pg.QueryResultRow>(
    name: string,
    sql: string,
    values: string[] = [],
  ): Promise<T[]> => {
    const client = new pg.Client({
      connectionString: need(env, name).replace(
        /^postgresql\+psycopg:/,
        "postgresql:",
      ),
      connectionTimeoutMillis: 2000,
    });
    client.on("error", () => {});
    await client.connect();
    try {
      return (await client.query<T>(sql, values)).rows;
    } finally {
      await client.end();
    }
  };
  const reachable = () =>
    query("DATABASE_URL_GATEWAY", "SELECT 1").then(
      () => true,
      () => false,
    );
  return {
    query,
    reachable,
    async stop() {
      stopped = true;
      await docker("stop");
    },
    async start() {
      if (!stopped) return;
      await docker("start");
      const deadline = Date.now() + 60000;
      while (!(await reachable())) {
        if (Date.now() > deadline) throw new Error("database did not return");
        await sleep(500);
      }
      stopped = false;
    },
  };
}

function startAgent(
  env: NodeJS.ProcessEnv,
  gateway: string,
  subject: string,
  workflow?: string,
) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"].includes(
        name.toUpperCase(),
      ),
    ),
  );
  const child = spawn(
    venvPython(process.cwd()),
    [
      "-m",
      "svagrant_agent.cli",
      "--events",
      ...(workflow ? ["--workflow", workflow] : []),
    ],
    {
      stdio: ["ignore", "pipe", "ignore"],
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
  const agent = {
    child,
    over: false,
    // What the run said at its end; none when it was killed.
    result: undefined as string | undefined,
    exited: new Promise<void>((done) => {
      child.once("close", () => done());
      child.once("error", () => done());
    }),
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    const event = json(line);
    if (event.type === "end") agent.result = String(event.result);
  });
  void agent.exited.then(() => (agent.over = true));
  return agent;
}

interface World {
  story: Story;
  services: ReturnType<typeof ownServices>;
  database: ReturnType<typeof ownDatabase>;
  proxy: Awaited<ReturnType<typeof hospitalProxy>>;
  identity: Record<string, string>;
  hidden: string[];
  secrets: Record<string, string>;
}

interface Result extends Facts {
  scenario: number;
  seconds: number;
  agentRuns: string[];
}

async function runScenario(world: World, scenario: number): Promise<Result> {
  const { services, database, proxy } = world;
  const { env, gateway, walletAuth } = world.story;
  const hospital = need(env, "SVAGRANT_HOSPITAL_URL");
  const attendant = need(env, "SVAGRANT_ATTENDANT_URL");
  const began = Date.now();
  const deadline = began + LIMIT_MS;
  const facts: Result = {
    scenario,
    seconds: 0,
    agentRuns: [],
    faultCreated: false,
    expectedBookings: EXPECTED_BOOKINGS,
    bookings: [],
    state: "",
    grants: [],
    extraBookings: 0,
    auditOk: false,
    claims: [],
    outage: [],
    leaks: [],
    unhealthy: [],
  };
  const wallet = new WalletStore({
    indexedDB,
    databaseName: `svagrant-crash-${randomUUID()}`,
  });
  const run = new Run(resolve(".scratch/dev/crash-unused.json"));
  const story: Story = { ...world.story, run, wallet };
  const recorder = await startRecorder(gateway);
  const heard: string[] = [];
  const keep = (name: string, value: string) => {
    world.secrets[`s${scenario}.${name}`] = value;
    return value;
  };
  const listen = async (url: string | URL, init?: RequestInit) => {
    const reply = await answer(url, init);
    heard.push(`${reply.headers}\n${reply.body}`);
    return reply;
  };
  const until = async <T,>(
    attempt: () => Promise<T | undefined> | T | undefined,
    ms = 30000,
  ): Promise<T> => {
    const end = Math.min(Date.now() + ms, deadline);
    do {
      const value = await attempt();
      if (value !== undefined) return value;
      await sleep(250);
    } while (Date.now() < end);
    throw new Error("timed out");
  };
  let agent: ReturnType<typeof startAgent> | undefined;
  let lastResult: string | undefined;
  const newAgent = (subject: string, workflow?: string) => {
    const next = startAgent(env, recorder.url, subject, workflow);
    void next.exited.then(() => {
      facts.agentRuns.push(next.result ?? "killed");
      if (next.result) lastResult = next.result;
    });
    return next;
  };
  let person: Person | undefined;
  let step = "practice copy";
  const at = (name: string) => {
    step = run.step = name;
  };

  try {
    const guest = (
      await call(run, step, walletAuth, "/v1/guests", 201, { body: {} })
    ).body;
    if (!Array.isArray(guest.people)) throw new Error();
    const meera = guest.people
      .map(object)
      .find((item) => item.persona === "meera");
    if (!meera) throw new Error();
    const her = await signIn(
      run,
      env,
      string(meera, "profile_id"),
      keep("password", string(meera, "password")),
    );
    person = her;
    const citizen = (
      label: string,
      path: string,
      expected: number,
      body?: unknown,
    ) =>
      call(run, label, gateway, path, expected, {
        body,
        headers: her.citizenHeaders,
      });
    const ticket = (
      await citizen("run ticket", "/api/v1/citizen/run-tickets", 201, {
        purpose: BOOK,
      })
    ).body;
    const claimed = Buffer.from(
      string(ticket, "ticket").split(".")[1] ?? "",
      "base64url",
    ).toString();
    const subject = keep("subject", string(json(claimed), "sub"));
    at("wallet profile");
    await wallet.createProfile(her.profile, her.password);
    await wallet.unlock(her.profile, her.password);
    await provisionCredential(story, her);

    at("agent workflow");
    agent = newAgent(subject);
    const told = (path: string) =>
      until(() => {
        const found = recorder.calls.find(
          (item) =>
            item.method === "POST" && item.path === path && item.status === 201,
        );
        return found ? json(found.body.toString()) : undefined;
      });
    const workflow = await told("/api/v1/workflows");
    const workflowId = string(workflow, "workflow_id");
    if (!Array.isArray(workflow.operations)) throw new Error();
    const operationRef = string(
      object(workflow.operations[0]),
      "operation_ref",
    );
    at("delegation approval");
    const grant = await told("/api/v1/delegations/request");
    await citizen(
      step,
      `/api/v1/citizen/delegations/${string(grant, "grant_id")}/approve`,
      200,
      {},
    );

    at("private form");
    const input = (
      await citizen(
        step,
        `/api/v1/citizen/workflows/${workflowId}/intent-input`,
        200,
        { operation: BOOK },
      )
    ).body;
    const bearer = {
      authorization: `Bearer ${keep("input_token", string(input, "input_token"))}`,
    };
    const slots = strings(
      (
        await call(run, "free slots", hospital, "/intents/slots", 200, {
          headers: bearer,
        })
      ).body.slots,
    );
    if (!slots.length) throw new Error();
    await call(run, "private intent", hospital, "/intents", 200, {
      body: {
        department: "cardiology",
        slot: slots[randomInt(slots.length)]!,
        reason: `made-up reason ${randomBytes(6).toString("hex")}`,
      },
      headers: bearer,
    });

    at("consent");
    const consent = await until(async () => {
      const body = (
        await call(run, step, walletAuth, "/v1/consents/pending", 200, {
          headers: her.walletHeaders,
        })
      ).body;
      if (!Array.isArray(body.items)) throw new Error();
      return body.items
        .map(object)
        .find((item) => item.workflow_id === workflowId);
    });
    const claims = strings(consent.requested_claims);
    const approved = await approveConsent(
      story,
      her,
      string(consent, "request_id"),
      claims,
    );
    at("presentation");
    const verified = await sendPresentation(
      await buildPresentation(wallet, her.profile, {
        approvedClaims: claims,
        audience: string(approved, "audience"),
        nonce: keep("nonce", string(approved, "nonce")),
      }),
      SERVICE,
      { [SERVICE]: `${hospital}/verifications/presentations` },
      string(consent, "verifier_challenge_ref"),
    );
    if (verified.result !== "VERIFIED") throw new Error();

    const asAgent = {
      authorization: `Bearer ${need(env, "SVAGRANT_AGENT_TOKEN")}`,
    };
    const view = async () => {
      const reply = await listen(
        new URL(`/api/v1/workflows/${workflowId}`, gateway),
        { headers: asAgent },
      );
      return { reply, state: stateOf(reply.body) };
    };
    at("waiting for the last yes");
    await until(async () =>
      (await view()).state === "AWAITING_OPERATION_APPROVAL" ? true : undefined,
    );

    const press = () =>
      listen(
        new URL(`/api/v1/citizen/operations/${operationRef}/approve`, gateway),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...her.citizenHeaders,
          },
          body: "{}",
        },
      );
    // She presses until it is taken; 409 means an earlier press already was.
    const pressUntilTaken = () =>
      until(async () => {
        const reply = await press();
        if (reply.status === 200 || reply.status === 409) return true;
        if (reply.status === 0 || reply.status >= 500) facts.outage.push(reply);
        await sleep(1000);
        return undefined;
      });
    const probes: Record<Exclude<Name, "issuer">, () => Promise<Answer>> = {
      gateway: async () => (await view()).reply,
      "wallet-auth": () =>
        listen(new URL("/v1/consents/pending", walletAuth), {
          headers: her.walletHeaders,
        }),
      hospital: () =>
        listen(
          new URL(
            `/operations/status?idempotency_key=${randomUUID()}`,
            hospital,
          ),
          {
            headers: {
              authorization: `Bearer ${need(env, "SVAGRANT_GATEWAY_HOSPITAL_TOKEN")}`,
            },
          },
        ),
      attendant: () =>
        listen(
          new URL(
            `/operations/status?idempotency_key=${randomUUID()}`,
            attendant,
          ),
          {
            headers: {
              authorization: `Bearer ${need(env, "SVAGRANT_GATEWAY_ATTENDANT_TOKEN")}`,
            },
          },
        ),
    };
    const probe = async (...names: (keyof typeof probes)[]) => {
      for (const name of names) facts.outage.push(await probes[name]());
    };
    const booked = (reply: Answer) =>
      reply.status === 200 && json(reply.body).status === "SUCCEEDED";
    // What the agent received while the gateway could not serve it.
    const agentOutage = (from: number) => {
      for (const item of recorder.calls)
        if (item.ended >= from && (item.status === 0 || item.status >= 500))
          facts.outage.push({
            status: item.status,
            body: item.body.toString(),
          });
    };
    // Arms the proxy, presses the last yes and waits for the agent's call.
    const atExecute = async (when: Held["when"], fault: Held["run"]) => {
      const reached = proxy.arm(when, fault);
      reached.catch(() => {});
      await citizen(
        "operation approval",
        `/api/v1/citizen/operations/${operationRef}/approve`,
        200,
        {},
      );
      at("fault at execute");
      await reached;
    };
    const databaseReturns = async () => {
      await database.start();
      facts.unhealthy = await services.down();
      if (facts.unhealthy.some((n) => n === "gateway" || n === "hospital"))
        throw new Error();
    };

    at("fault");
    const outageFrom = performance.now();
    if (scenario === 1 || scenario === 2) {
      await atExecute(scenario === 1 ? "after" : "before", async (reply) => {
        await services.kill("gateway");
        facts.faultCreated =
          !(await services.healthy("gateway")) &&
          (scenario === 2 || booked(reply));
        await probe("gateway");
        return false;
      });
      agentOutage(outageFrom);
      at("gateway restart");
      await services.start("gateway");
    } else if (scenario === 3) {
      await atExecute("before", async () => {
        await services.kill("hospital");
        facts.faultCreated = !(await services.healthy("hospital"));
        await probe("hospital");
        return false;
      });
      at("hospital restart");
      await services.start("hospital");
    } else if (scenario === 4) {
      await atExecute("after", (reply) => {
        facts.faultCreated = booked(reply);
        return Promise.resolve(false);
      });
    } else if (scenario === 8) {
      await atExecute("after", async (reply) => {
        const running = !agent!.over && !agent!.result;
        agent!.child.kill("SIGKILL");
        await agent!.exited;
        facts.faultCreated = running && booked(reply);
        return true;
      });
    } else if (scenario === 5 || scenario === 6) {
      await database.stop();
      const stoppedAt = Date.now();
      facts.faultCreated = !(await database.reachable());
      if (scenario === 6) {
        const first = await press();
        facts.outage.push(first);
        facts.faultCreated &&= first.status !== 200;
      }
      do {
        await probe("gateway", "wallet-auth", "hospital", "attendant");
        await sleep(2000);
      } while (scenario === 5 && Date.now() - stoppedAt < 10000);
      agentOutage(outageFrom);
      at("database return");
      await databaseReturns();
      at("last yes after the outage");
      await pressUntilTaken();
    } else {
      for (const name of NAMES) await services.kill(name);
      facts.faultCreated = (await services.down()).length === NAMES.length;
      await probe("gateway", "wallet-auth", "hospital", "attendant");
      agentOutage(outageFrom);
      at("restart of all");
      for (const name of NAMES) await services.start(name);
      at("last yes after the restart");
      await pressUntilTaken();
    }

    // A run that ends is followed by a new one, as the page does.
    at("settle");
    let readySince: number | undefined;
    for (;;) {
      if (Date.now() > deadline) throw new Error();
      const { state } = await view();
      if (agent.over) {
        if (lastResult && state === "COMPLETED") break;
        agent = newAgent(subject, workflowId);
        readySince = undefined;
      } else if (state === "READY_FOR_EXECUTION") {
        // A run that saw a failed booking waits for a new form nobody sends.
        readySince ??= Date.now();
        if (Date.now() - readySince > 10000) {
          agent.child.kill();
          await agent.exited;
        }
      } else readySince = undefined;
      await sleep(2000);
    }
  } catch {
    facts.failedStep = step;
  }

  // What is left, also after a failed step.
  try {
    agent?.child.kill();
    await agent?.exited;
    await database.start();
    const down = await services.down();
    facts.unhealthy = [...new Set([...facts.unhealthy, ...down])];
    for (const name of down) {
      await services.kill(name);
      await services.start(name);
    }
    const workflowCall = recorder.calls.find(
      (item) => item.path === "/api/v1/workflows" && item.status === 201,
    );
    if (workflowCall) {
      const workflowId = string(
        json(workflowCall.body.toString()),
        "workflow_id",
      );
      const column = async (name: string, sql: string) =>
        (await database.query<{ v: string }>(name, sql, [workflowId])).map(
          (row) => row.v,
        );
      const rows = () =>
        column(
          "DATABASE_URL_HOSPITAL",
          "SELECT status AS v FROM hospital_bookings WHERE workflow_id = $1",
        );
      facts.bookings = await rows();
      facts.grants = await column(
        "DATABASE_URL_GATEWAY",
        "SELECT state AS v FROM delegation_grants WHERE workflow_id = $1 AND grant_type = 'OPERATION_AUTHORIZATION'",
      );
      const asAgent = {
        authorization: `Bearer ${need(env, "SVAGRANT_AGENT_TOKEN")}`,
      };
      facts.state = stateOf(
        (
          await listen(new URL(`/api/v1/workflows/${workflowId}`, gateway), {
            headers: asAgent,
          })
        ).body,
      );
      const says = (state: string): Claim["says"] =>
        ["SUCCEEDED", "COMPLETED"].includes(state)
          ? "booked"
          : ["FAILED", "CANCELLED", "EXPIRED"].includes(state)
            ? "failed"
            : "open";
      facts.claims.push({ by: "agent view", says: says(facts.state) });
      if (lastResult)
        facts.claims.push({ by: "agent run", says: says(lastResult) });
      // Only when the booking is there may a second execute prove anything.
      if (facts.bookings.includes("SUCCEEDED")) {
        await listen(new URL("/api/v1/operations/execute", gateway), {
          method: "POST",
          headers: {
            ...asAgent,
            "content-type": "application/json",
            "Idempotency-Key": randomUUID(),
          },
          body: JSON.stringify({ workflow_id: workflowId, operation: BOOK }),
        });
        facts.extraBookings = (await rows()).length - facts.bookings.length;
      }
      // What she is shown: her own list of bookings.
      const list = await listen(new URL("/api/v1/citizen/bookings", gateway), {
        headers: person!.citizenHeaders,
      });
      const items = json(list.body).items;
      if (list.status !== 200 || !Array.isArray(items))
        facts.failedStep ??= "her list of bookings";
      else {
        const mine = items
          .map(object)
          .filter((item) => item.workflow_id === workflowId)
          .map((item) => String(item.state));
        facts.claims.push({
          by: "citizen list",
          says: says(
            mine.includes("SUCCEEDED") ? "SUCCEEDED" : (mine[0] ?? ""),
          ),
        });
      }
    }
    facts.auditOk = await promisify(execFile)(
      venvPython(process.cwd()),
      ["-m", "svagrant_gateway.audit.verify"],
      {
        env: {
          ...process.env,
          DATABASE_URL_GATEWAY: need(env, "DATABASE_URL_GATEWAY"),
        },
        windowsHide: true,
      },
    ).then(
      () => true,
      () => false,
    );
  } catch {
    facts.failedStep ??= "reading what is left";
  }
  const received = [
    ...heard,
    ...recorder.calls.map(
      (item) => `${item.headers.join("\n")}\n${item.body.toString()}`,
    ),
  ];
  facts.leaks = [
    ...new Set(
      received.flatMap((text) => leaked(text, world.identity, world.hidden)),
    ),
  ];
  await recorder.close();
  await wallet.close();
  facts.seconds = Math.round((Date.now() - began) / 1000);
  return facts;
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  const dirty =
    git("status", "--porcelain", "--untracked-files=no") !== "" ||
    git("ls-files", "scripts/story/crash.mts") === "";

  const loaded = await loadStory(
    new WalletStore({ indexedDB, databaseName: "svagrant-crash-unused" }),
  );
  const env = withDefaults({ ...process.env, ...loaded.story.env });
  env.SVAGRANT_RATE_LIMITS = "off";
  env.SVAGRANT_HOSPITAL_PORT = String(await freePort());
  const profile = object(loaded.profiles.meera);
  const address = object(profile.residential_address);
  const identity = {
    identity_number: string(profile, "identity_number"),
    full_name: string(profile, "full_name"),
    date_of_birth: string(profile, "date_of_birth"),
    care_of: string(address, "care_of"),
    street: string(address, "street"),
    locality: string(address, "locality"),
    city: string(address, "vtc"),
    state: string(address, "state"),
    pincode: string(address, "pincode"),
  };
  const urls = Object.entries(env)
    .filter(([name]) => name.startsWith("DATABASE_URL_"))
    .map(([, value]) => new URL(value!));
  const hidden = [...new Set(urls.flatMap((url) => [url.host, url.password]))];
  const secrets: Record<string, string> = {
    ...identity,
    agent_token: need(env, "SVAGRANT_AGENT_TOKEN"),
    hospital_token: need(env, "SVAGRANT_GATEWAY_HOSPITAL_TOKEN"),
    ...Object.fromEntries(
      urls.map((url, index) => [`database_password_${index}`, url.password]),
    ),
  };

  const services = ownServices(env);
  const database = ownDatabase(env, options.database);
  if (!(await database.reachable()))
    throw new Error("The database is not running");
  // Anything already answering would be tested in place of the children.
  if ((await services.down()).length !== NAMES.length)
    throw new Error("Stop the running services first");
  await mkdir(resolve(".scratch/crash-logs"), { recursive: true });
  const proxy = await hospitalProxy(
    Number(new URL(need(env, "SVAGRANT_HOSPITAL_URL")).port),
    Number(env.SVAGRANT_HOSPITAL_PORT),
  );
  const world: World = {
    story: { ...loaded.story, env },
    services,
    database,
    proxy,
    identity,
    hidden,
    secrets,
  };

  const results: (Result & ReturnType<typeof verdict>)[] = [];
  const stopAll = async () => {
    for (const name of NAMES) await services.kill(name);
    proxy.close();
    await database.start();
  };
  process.once("SIGINT", () => {
    void stopAll().finally(() => process.exit(1));
  });
  try {
    for (const name of NAMES) await services.start(name);
    for (const scenario of options.only) {
      const facts = await runScenario(world, scenario);
      const result = { ...facts, ...verdict(facts) };
      results.push(result);
      console.log(
        `${scenario} ${result.verdict.padEnd(8)}${SCENARIOS[scenario]}: ${result.bookings.length} booking(s), ${result.state || "no state"}, ${result.seconds} s`,
      );
      for (const line of result.broken) console.log(`    ${line}`);
    }
  } finally {
    await stopAll();
  }

  const document = {
    test: "crash and restart on the real services",
    startedAt,
    commit,
    dirty,
    node: process.version,
    scenarios: results.map((result) => ({
      name: SCENARIOS[result.scenario],
      ...result,
      // Status and code only; an answer's text stays out of the file.
      outage: result.outage.map((item) => {
        const error = json(item.body).error;
        return {
          status: item.status,
          clean: cleanOutageAnswer(item),
          ...(error ? { code: String(object(error).code) } : {}),
        };
      }),
    })),
  };
  const text = JSON.stringify(document, null, 2);
  assertNoDetails(text, secrets);
  const stamp = startedAt.replace(/[-:]|\.\d+/g, "");
  const file = resolve(`evaluation/results/crash-${stamp}.json`);
  await mkdir(resolve("evaluation/results"), { recursive: true });
  await writeFile(file, `${text}\n`, { flag: "wx" });
  console.log(file);
  process.exitCode =
    results.length && results.every((item) => item.verdict === "passed")
      ? 0
      : 1;
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The test failed");
  process.exitCode = 1;
});
