import type { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, expect, test } from "vitest";

import { buildRunnerApp, type RunnerOptions } from "../src/app.js";
import { loadRunnerConfig } from "../src/config.js";

const agentToken = `sga_${randomBytes(32).toString("base64url")}`;
let privateKey: CryptoKey;
let publicJwk: JWK;
beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  privateKey = pair.privateKey;
  publicJwk = await exportJWK(pair.publicKey);
});

const apps: ReturnType<typeof buildRunnerApp>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

const now = new Date("2026-12-04T00:00:00Z");
const nowSeconds = now.getTime() / 1000;

function child() {
  const events = new EventEmitter();
  const fake = Object.assign(events, {
    pid: 1,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill() {
      fake.killed = true;
      fake.stdout.end();
      events.emit("close", null, "SIGTERM");
      return true;
    },
  });
  return fake;
}

function harness(overrides: Partial<RunnerOptions> = {}) {
  let current = now;
  const children: ReturnType<typeof child>[] = [];
  const spawned: { python: string; env: NodeJS.ProcessEnv }[] = [];
  const cancels: { url: string; init: RequestInit }[] = [];
  const logs: string[] = [];
  const app = buildRunnerApp({
    gatewayPublicJwk: publicJwk,
    gatewayUrl: "http://gateway.svagrant.localhost:3000",
    agentToken,
    python: "python",
    cwd: ".",
    agentEnv: { PYTHONPATH: "src" },
    runLimit: 4,
    runsPerDay: 300,
    now: () => current,
    rateLimit: false,
    spawnImpl: ((
      python: string,
      _args: string[],
      options: { env: NodeJS.ProcessEnv },
    ) => {
      spawned.push({ python, env: options.env });
      children.push(child());
      return children.at(-1);
    }) as unknown as typeof spawn,
    fetchImpl: ((input: URL, init: RequestInit) => {
      cancels.push({ url: input.toString(), init });
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch,
    logStream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs.push(chunk.toString());
        callback();
      },
    }),
    ...overrides,
  });
  apps.push(app);
  const start = (ticket?: string, payload: object = {}) =>
    app.inject({
      method: "POST",
      url: "/runs",
      headers: ticket ? { authorization: `Bearer ${ticket}` } : {},
      payload,
    });
  const read = (id: string, token: string, query = "") =>
    app.inject({
      method: "GET",
      url: `/runs/${id}${query}`,
      headers: { authorization: `Bearer ${token}` },
    });
  const stop = (id: string, token: string, payload: object = {}) =>
    app.inject({
      method: "POST",
      url: `/runs/${id}/stop`,
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
  async function run(claims: Record<string, unknown> = {}) {
    const response = await start(await ticket(claims));
    expect(response.statusCode).toBe(201);
    return response.json<{ run_id: string; run_token: string }>();
  }
  return {
    app,
    children,
    spawned,
    cancels,
    logs,
    start,
    read,
    stop,
    run,
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function ticket(
  claims: Record<string, unknown> = {},
  key: CryptoKey | Uint8Array = privateKey,
  alg = "ES256",
  typ: string | undefined = "run-ticket+jwt",
) {
  return new SignJWT({
    iss: "svagrant-gateway",
    aud: "agent-runner",
    sub: randomUUID(),
    jti: randomUUID(),
    purpose: "book_appointment",
    exp: nowSeconds + 60,
    ...claims,
  })
    .setProtectedHeader({ alg, ...(typ ? { typ } : {}) })
    .sign(key);
}
const code = (response: { json: () => unknown }) =>
  (response.json() as { error: { code: string } }).error.code;

test("H3-RUNS a ticket starts one agent with the ticket's subject and returns a run token", async () => {
  const h = harness();
  const subject = randomUUID();
  const workflow = randomUUID();
  const one = await h.run({ sub: subject });
  expect(one.run_token).toMatch(/^sgr_[A-Za-z0-9_-]{43}$/);
  expect(h.spawned[0]!.env).toEqual({
    PYTHONPATH: "src",
    SVAGRANT_AGENT_SUBJECT_REF: subject,
    SVAGRANT_AGENT_PURPOSE: "book_appointment",
  });
  await h.run({ purpose: "issue_attendant_pass", workflow_id: workflow });
  expect(h.spawned[1]!.env.SVAGRANT_AGENT_WORKFLOW_ID).toBe(workflow);
  expect(h.logs.join("")).not.toContain(subject);
});

test("AUTH a ticket works once", async () => {
  const h = harness();
  const once = await ticket();
  expect((await h.start(once)).statusCode).toBe(201);
  h.children[0]!.kill();
  const again = await h.start(once);
  expect(again.statusCode).toBe(401);
  expect(h.spawned).toHaveLength(1);
});

test("AUTH a ticket that is not exactly the gateway's starts nothing", async () => {
  const h = harness();
  const other = await generateKeyPair("ES256");
  const bad = [
    undefined,
    "not-a-ticket",
    await ticket({}, other.privateKey),
    await ticket({}, randomBytes(32), "HS256"),
    await ticket({ iss: "someone" }),
    await ticket({ aud: "demo-hospital" }),
    await ticket({ aud: ["agent-runner", "x"] }),
    await ticket({ exp: nowSeconds - 1 }),
    await ticket({ exp: nowSeconds + 120 }),
    await ticket({ exp: undefined }),
    await ticket({ jti: undefined }),
    await ticket({ sub: "meera" }),
    await ticket({ purpose: "anything" }),
    await ticket({ purpose: "issue_attendant_pass" }),
    await ticket({ workflow_id: "../x" }),
    await ticket({ admin: true }),
    await ticket({}, privateKey, "ES256", "JWT"),
    await ticket({}, privateKey, "ES256", ""),
  ];
  for (const value of bad)
    expect([value, (await h.start(value)).statusCode]).toEqual([value, 401]);
  expect(h.spawned).toEqual([]);
});

test("H3-RUNS unknown fields are refused", async () => {
  const h = harness();
  const response = await h.start(await ticket(), { subject: randomUUID() });
  expect(response.statusCode).toBe(422);
  expect(h.spawned).toEqual([]);
});

test("H3-RUNS one run per person, a global cap and a daily cap", async () => {
  const h = harness({ runLimit: 2, runsPerDay: 3 });
  const subject = randomUUID();
  await h.run({ sub: subject });
  const active = await h.start(await ticket({ sub: subject }));
  expect([active.statusCode, code(active)]).toEqual([409, "RUN_ACTIVE"]);
  await h.run();
  const full = await h.start(await ticket());
  expect([full.statusCode, code(full)]).toEqual([503, "DEMO_BUSY"]);
  h.children[0]!.kill();
  await h.run({ sub: subject });
  h.children[1]!.kill();
  const daily = await h.start(await ticket());
  expect([daily.statusCode, code(daily)]).toEqual([503, "DEMO_BUSY"]);
  h.advance(86_400_000);
  expect(
    (await h.start(await ticket({ exp: nowSeconds + 86_460 }))).statusCode,
  ).toBe(201);
});

test("H3-RUNS events are the checked ones only, read with the run token", async () => {
  const h = harness();
  const subject = randomUUID();
  const { run_id, run_token } = await h.run({ sub: subject });
  const workflow = randomUUID();
  for (const line of [
    { type: "step", tool: "create_workflow", workflow_id: workflow },
    { type: "step", tool: "create_workflow", name: "TEST_PRIVATE" },
    { type: "step", tool: "get_workflow", workflow_id: subject },
    { type: "end", result: "SUCCEEDED" },
  ])
    h.children[0]!.stdout.write(JSON.stringify(line) + "\n");
  await setImmediate();
  const response = await h.read(run_id, run_token);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toEqual({
    events: [
      { type: "step", tool: "create_workflow", workflow_id: workflow },
      { type: "end", result: "SUCCEEDED" },
    ],
    next: 2,
    status: "running",
  });
  expect(
    (await h.read(run_id, run_token, "?after=1")).json<{ events: unknown[] }>()
      .events,
  ).toHaveLength(1);
  expect((await h.read(run_id, run_token, "?all=1")).statusCode).toBe(422);
});

test("AUTH a wrong token, another run's token and an unknown run all answer the same 404", async () => {
  const h = harness();
  const mine = await h.run();
  const theirs = await h.run();
  const unknown = await h.read(randomUUID(), mine.run_token);
  expect(unknown.statusCode).toBe(404);
  for (const response of [
    await h.read(theirs.run_id, mine.run_token),
    await h.read(mine.run_id, "sgr_wrong"),
    await h.stop(theirs.run_id, mine.run_token),
  ]) {
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe(unknown.body);
  }
  expect(h.children[1]!.killed).toBe(false);
});

test("H3-RUNS stop ends the process and cancels a booking workflow, never for a pass run", async () => {
  const h = harness();
  const workflow = randomUUID();
  const booking = await h.run();
  h.children[0]!.stdout.write(
    JSON.stringify({
      type: "step",
      tool: "create_workflow",
      workflow_id: workflow,
    }) + "\n",
  );
  await setImmediate();
  expect(
    (await h.stop(booking.run_id, booking.run_token, { x: 1 })).statusCode,
  ).toBe(422);
  const stopped = await h.stop(booking.run_id, booking.run_token);
  expect(stopped.json()).toEqual({ status: "failed" });
  expect(h.children[0]!.killed).toBe(true);
  expect(h.cancels).toHaveLength(1);
  expect(h.cancels[0]!.url).toBe(
    `http://gateway.svagrant.localhost:3000/api/v1/workflows/${workflow}/cancel`,
  );
  expect(h.cancels[0]!.init.headers).toMatchObject({
    authorization: `Bearer ${agentToken}`,
  });

  const pass = await h.run({
    purpose: "issue_attendant_pass",
    workflow_id: randomUUID(),
  });
  await h.stop(pass.run_id, pass.run_token);
  expect(h.cancels).toHaveLength(1);
});

test("H3-LIMITS starting runs is limited by address", async () => {
  const h = harness({ rateLimit: true });
  for (let i = 0; i < 20; i++) expect((await h.start()).statusCode).toBe(401);
  const refused = await h.start();
  expect([refused.statusCode, code(refused)]).toEqual([429, "RATE_LIMITED"]);
});

test("the agent process gets no other service's secret", async () => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const directory = `../../.scratch/runner-test-${randomUUID()}`;
  await mkdir(directory, { recursive: true });
  const keyFile = `${directory}/gateway.public.jwk.json`;
  await writeFile(keyFile, JSON.stringify(publicJwk));
  const env = {
    PATH: "p",
    SVAGRANT_GATEWAY_URL: "http://gateway.svagrant.localhost:3000",
    SVAGRANT_AGENT_TOKEN: agentToken,
    SVAGRANT_GATEWAY_PUBLIC_JWK_FILE: keyFile,
    DATABASE_URL_GATEWAY: "TEST_PRIVATE_db",
    SVAGRANT_WALLET_SERVICE_TOKEN: "TEST_PRIVATE_wallet",
    LLM_API_KEY: "TEST_PRIVATE_model",
    SVAGRANT_AGENT_PYTHON: "custom-python",
  };
  const config = await loadRunnerConfig(env, ".");
  expect(config.python).toBe("custom-python");
  expect([config.runLimit, config.runsPerDay]).toEqual([4, 2000]);
  // A person who only thinks frees the slot soon; the page starts a new run.
  expect(config.agentEnv.SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS).toBe("90");
  expect(JSON.stringify(config.agentEnv)).not.toContain("TEST_PRIVATE");
  await expect(
    loadRunnerConfig({ ...env, SVAGRANT_RUN_LIMIT: "0" }, "."),
  ).rejects.toThrow("SVAGRANT_RUN_LIMIT");
  await expect(
    loadRunnerConfig({ ...env, SVAGRANT_AGENT_TOKEN: "x" }, "."),
  ).rejects.toThrow("agent token");
});

test("H3-LIMITS a run is read up to 180 times a minute from one address", async () => {
  const h = harness({ rateLimit: true });
  const read = () => h.read(randomUUID(), "x");
  for (let i = 0; i < 180; i++) expect((await read()).statusCode).toBe(404);
  const refused = await read();
  expect([refused.statusCode, code(refused)]).toEqual([429, "RATE_LIMITED"]);
});
