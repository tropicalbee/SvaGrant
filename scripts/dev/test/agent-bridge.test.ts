import type { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, expect, test, vi } from "vitest";

import { buildBridge, CODES, STATES, TOOLS } from "../agent-bridge.mts";
import { bridgeDefinition } from "../up.mts";

const token = `sga_${"T".repeat(43)}`;
const subject = randomUUID();
const workflow = randomUUID();
const root = resolve(".scratch", `LIVE3-bridge-${randomUUID()}`);
const origin = "http://agent.svagrant.localhost:3005";
const env = {
  PATH: "runtime-path",
  SystemRoot: "runtime-root",
  SVAGRANT_DEMO_AGENT_URL: origin,
  SVAGRANT_GATEWAY_URL: "http://gateway.svagrant.localhost:3000",
  SVAGRANT_AGENT_TOKEN: token,
  SVAGRANT_AGENT_TOKEN_SHA256: "TEST_PRIVATE_hash",
  SVAGRANT_AGENT_SUBJECT_REF: "TEST_PRIVATE_other_subject",
  SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS: "5",
  SVAGRANT_MEERA_PASSWORD: "TEST_PRIVATE_password",
  DATABASE_URL_GATEWAY: "TEST_PRIVATE_database",
  LLM_GROQ_API_KEY: "TEST_PRIVATE_model_key",
  PYTHONPATH: "TEST_PRIVATE_path",
  NODE_OPTIONS: "TEST_PRIVATE_options",
};
const local = {
  host: "agent.svagrant.localhost:3005",
  "content-type": "application/json",
  "x-svagrant-demo": "1",
};

beforeAll(() => {
  mkdirSync(resolve(root, ".scratch/dev"), { recursive: true });
  writeFileSync(
    resolve(root, ".scratch/dev/seed.json"),
    JSON.stringify({ subject_ref: subject }),
  );
});

const bridges: ReturnType<typeof buildBridge>[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((app) => app.close()));
});

const tick = () => new Promise<void>((done) => setImmediate(done));

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => {
      void exit();
      return true;
    }),
  });
  async function say(...lines: unknown[]) {
    for (const line of lines)
      child.stdout.write(
        `${typeof line === "string" ? line : JSON.stringify(line)}\n`,
      );
    await tick();
  }
  async function exit(): Promise<void> {
    child.stdout.end();
    child.stderr.end();
    await tick();
    child.emit("close");
  }
  return Object.assign(child, { say, exit });
}

function bridge(overrides: NodeJS.ProcessEnv = {}, at = root) {
  const children: ReturnType<typeof fakeChild>[] = [];
  const spawnImpl = vi.fn(() => {
    const child = fakeChild();
    children.push(child);
    return child;
  });
  const gateway = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({}, { status: 200 })),
  );
  const app = buildBridge({
    root: at,
    env: { ...env, ...overrides },
    spawnImpl: spawnImpl as unknown as typeof spawn,
    fetchImpl: gateway,
  });
  bridges.push(app);
  const post = (url: string, payload: unknown = {}, headers = local) =>
    app.inject({
      method: "POST",
      url,
      headers,
      payload: JSON.stringify(payload),
    });
  const get = (url: string, host = local.host) =>
    app.inject({ method: "GET", url, headers: { host } });
  async function begin() {
    const response = await post("/demo/runs");
    expect(response.statusCode).toBe(201);
    const url = `/demo/runs/${response.json<Started>().run_id}`;
    return { url, child: children.at(-1)! };
  }
  return { app, spawnImpl, gateway, post, get, begin, children };
}

const created = {
  type: "step",
  tool: "create_workflow",
  status: 201,
  state: "DRAFT",
  workflow_id: workflow,
};
type Started = { run_id: string };
type Page = { events: unknown[]; status: string };

const succeeded = { type: "end", result: "SUCCEEDED" };
const refusal = (code: string) => ({ error: { code } });

test("LIVE3-01 PRIV-01 one agent starts, without a shell, on allowed variables only", async () => {
  const { begin, spawnImpl } = bridge();
  await begin();
  const [executable, args, options] = spawnImpl.mock.calls[0] as unknown as [
    string,
    string[],
    { env: NodeJS.ProcessEnv; shell?: boolean },
  ];
  expect(executable).toBe(
    resolve(
      root,
      process.platform === "win32"
        ? ".venv/Scripts/python.exe"
        : ".venv/bin/python",
    ),
  );
  expect(args).toEqual(["-m", "svagrant_agent.cli", "--events"]);
  expect(options.shell).toBeUndefined();
  expect(options.env).toEqual({
    PATH: "runtime-path",
    SystemRoot: "runtime-root",
    SVAGRANT_GATEWAY_URL: env.SVAGRANT_GATEWAY_URL,
    SVAGRANT_AGENT_TOKEN: token,
    SVAGRANT_AGENT_SUBJECT_REF: subject,
    SVAGRANT_AGENT_PROVIDER: "scripted",
    SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS: "600",
    PYTHONPATH: resolve(root, "python/agent/src"),
  });
});

test("LIVE3-01 PRIV-01 model keys reach the agent only when a model is selected", async () => {
  const { begin, spawnImpl } = bridge({
    SVAGRANT_AGENT_PROVIDER: "openai_compatible",
  });
  await begin();
  const [, , options] = spawnImpl.mock.calls[0] as unknown as [
    string,
    string[],
    { env: NodeJS.ProcessEnv },
  ];
  expect(options.env.LLM_GROQ_API_KEY).toBe(env.LLM_GROQ_API_KEY);
  expect(options.env).not.toHaveProperty("DATABASE_URL_GATEWAY");
});

test("LIVE3-02 events are returned after the index, with the run status", async () => {
  const { begin, get } = bridge();
  const { url, child } = await begin();
  await child.say(created);
  expect((await get(url)).json()).toEqual({
    events: [created],
    next: 1,
    status: "running",
  });
  await child.say(succeeded);
  await child.exit();
  expect((await get(`${url}?after=1`)).json()).toEqual({
    events: [succeeded],
    next: 2,
    status: "ended",
  });
  expect((await get(`${url}?after=x`)).statusCode).toBe(422);
});

test("LIVE3-03 PRIV-02 a line outside the allow-list is dropped whole", async () => {
  const { begin, get } = bridge();
  const { url, child } = await begin();
  const bad = [
    "not json TEST_PRIVATE",
    "null",
    { ...created, note: "TEST_PRIVATE" },
    { ...created, workflow_id: "TEST_PRIVATE" },
    { ...created, grant_id: "TEST_PRIVATE" },
    { ...created, request_id: "TEST_PRIVATE" },
    { ...created, execution_id: `${workflow}TEST_PRIVATE` },
    { ...created, tool: "TEST_PRIVATE" },
    { ...created, state: "TEST_PRIVATE" },
    { ...created, error: "TEST_PRIVATE" },
    { ...created, status: "TEST_PRIVATE" },
    { ...created, type: "TEST_PRIVATE" },
    { type: "step", status: 200 },
    { type: "end" },
    { type: "end", result: "TEST_PRIVATE" },
    { ...succeeded, message: "TEST_PRIVATE" },
    '{"type":"step","tool":"get_workflow","__proto__":"TEST_PRIVATE"}',
    { ...created, workflow_id: subject },
  ];
  await child.say(...bad, created);
  expect((await get(url)).json()).toEqual({
    events: [created],
    next: 1,
    status: "running",
  });
});

test("LIVE3-04 a second start is refused and two runs do not mix", async () => {
  const { begin, post, get, spawnImpl } = bridge();
  const both = await Promise.all([post("/demo/runs"), post("/demo/runs")]);
  expect(both.map((response) => response.statusCode).sort()).toEqual([
    201, 409,
  ]);
  expect(both.find((r) => r.statusCode === 409)!.json()).toEqual(
    refusal("RUN_ACTIVE"),
  );
  expect(spawnImpl).toHaveBeenCalledOnce();
  const first = `/demo/runs/${both.find((r) => r.statusCode === 201)!.json<Started>().run_id}`;
  const firstChild = spawnImpl.mock.results[0]!.value as ReturnType<
    typeof fakeChild
  >;
  await firstChild.say(created);
  await firstChild.exit();
  const second = await begin();
  const other = { ...created, workflow_id: randomUUID() };
  await second.child.say(other);
  expect((await get(first)).json<Page>().events).toEqual([created]);
  expect((await get(second.url)).json<Page>().events).toEqual([other]);
  const unknown = await get(`/demo/runs/${randomUUID()}`);
  expect(unknown.statusCode).toBe(404);
  expect(unknown.json()).toEqual(refusal("NOT_FOUND"));
});

test.each([
  [
    "a wrong Host",
    { ...local, host: "evil.example:3005" },
    {},
    403,
    "HOST_REFUSED",
  ],
  [
    "no demo header",
    { ...local, "x-svagrant-demo": "" },
    {},
    403,
    "HEADER_REQUIRED",
  ],
  [
    "a text/plain body",
    { ...local, "content-type": "text/plain" },
    {},
    415,
    "CONTENT_TYPE_REQUIRED",
  ],
  [
    "a body over 1 KiB",
    local,
    { a: "x".repeat(1100) },
    413,
    "PAYLOAD_TOO_LARGE",
  ],
  ["an added field", local, { subject: "x" }, 422, "VALIDATION_ERROR"],
])(
  "LIVE3-05 AUTH-10 a start with %s is refused and starts nothing",
  async (_name, headers, payload, status, code) => {
    const { post, spawnImpl } = bridge();
    const response = await post("/demo/runs", payload, headers);
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual(refusal(code));
    expect(spawnImpl).not.toHaveBeenCalled();
  },
);

test("LIVE3-05 AUTH-10 reads need the Host too and no cross-origin header is sent", async () => {
  const { app, get } = bridge();
  expect((await get("/healthz", "evil.example")).statusCode).toBe(403);
  expect((await get("/healthz")).json()).toEqual({ status: "ok" });
  expect((await get("/healthz", "localhost:3005")).statusCode).toBe(200);
  const preflight = await app.inject({
    method: "OPTIONS",
    url: "/demo/runs",
    headers: {
      host: local.host,
      origin: "http://evil.example",
      "access-control-request-method": "POST",
    },
  });
  expect(preflight.statusCode).toBe(404);
  expect(
    Object.keys(preflight.headers).filter((name) =>
      name.startsWith("access-control-"),
    ),
  ).toEqual([]);
});

test("LIVE3-06 a missing end event or a crash is failed; a warning is not", async () => {
  const { begin, get } = bridge();
  const silent = await begin();
  await silent.child.exit();
  expect((await get(silent.url)).json<Page>().status).toBe("failed");
  const noisy = await begin();
  await noisy.child.say(succeeded);
  noisy.child.stderr.write("TEST_PRIVATE warning");
  await noisy.child.exit();
  const answer = await get(noisy.url);
  expect(answer.json<Page>().status).toBe("ended");
  expect(answer.body).not.toContain("TEST_PRIVATE");
  for (const [code, signal] of [
    [3, null],
    [null, "SIGKILL"],
  ]) {
    const crashed = await begin();
    await crashed.child.say(succeeded);
    crashed.child.emit("close", code, signal);
    expect((await get(crashed.url)).json<Page>().status).toBe("failed");
  }
});

test("LIVE3-07 stop ends the process, cancels as the agent and is safe to repeat", async () => {
  const { begin, post, gateway } = bridge();
  const { url, child } = await begin();
  await child.say(created);
  const first = await post(`${url}/stop`);
  expect(first.json()).toEqual({ status: "failed" });
  gateway.mockResolvedValueOnce(Response.json({}, { status: 409 }));
  expect((await post(`${url}/stop`)).json()).toEqual({ status: "failed" });
  expect(child.kill).toHaveBeenCalledOnce();
  const [one, two] = gateway.mock.calls;
  expect((one![0] as URL).href).toBe(
    `${env.SVAGRANT_GATEWAY_URL}/api/v1/workflows/${workflow}/cancel`,
  );
  expect(one![1]).toMatchObject({
    method: "POST",
    redirect: "error",
    body: "{}",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(one![1]!.headers).toEqual(two![1]!.headers);
  gateway.mockResolvedValueOnce(Response.json({}, { status: 500 }));
  const failed = await post(`${url}/stop`);
  expect(failed.statusCode).toBe(502);
  expect(failed.json()).toEqual(refusal("CANCEL_FAILED"));
});

test("LIVE3-08 extra_claim sends the added claim and returns the gateway's answer", async () => {
  const { begin, post, gateway } = bridge();
  const { url, child } = await begin();
  const probe = () => post(`${url}/probes`, { kind: "extra_claim" });
  expect((await probe()).json()).toEqual(refusal("NOT_READY"));
  await child.say(created);
  gateway.mockResolvedValueOnce(
    Response.json(
      { error: { code: "VALIDATION_ERROR", message: "TEST_PRIVATE" } },
      { status: 422 },
    ),
  );
  const answer = await probe();
  expect(answer.statusCode).toBe(200);
  expect(answer.json()).toEqual({ status: 422, code: "VALIDATION_ERROR" });
  const [address, init] = gateway.mock.calls[0]!;
  expect((address as URL).href).toBe(
    `${env.SVAGRANT_GATEWAY_URL}/api/v1/consents/request`,
  );
  expect(JSON.parse(init!.body as string)).toEqual({
    workflow_id: workflow,
    operation: "book_appointment",
    requested_claims: ["identity_number"],
  });
  // A gateway that wrongly accepts is reported as it answered.
  gateway.mockResolvedValueOnce(
    Response.json({ error: { code: "TEST_PRIVATE" } }, { status: 201 }),
  );
  expect((await probe()).json()).toEqual({ status: 201, code: null });
  gateway.mockRejectedValueOnce(new Error("TEST_PRIVATE"));
  expect((await probe()).json()).toEqual(refusal("GATEWAY_UNAVAILABLE"));
  expect((await post(`${url}/probes`, { kind: "other" })).statusCode).toBe(422);
});

test("LIVE3-08 AUTH-10 second_booking is refused until the run succeeded", async () => {
  const { begin, post, gateway } = bridge();
  const failed = await begin();
  const probe = (url: string) =>
    post(`${url}/probes`, { kind: "second_booking" });
  await failed.child.say(created);
  expect((await probe(failed.url)).json()).toEqual(
    refusal("RUN_NOT_SUCCEEDED"),
  );
  await failed.child.say({ type: "end", result: "FAILED" });
  await failed.child.exit();
  expect((await probe(failed.url)).statusCode).toBe(409);
  expect(gateway).not.toHaveBeenCalled();

  const good = await begin();
  await good.child.say(created, succeeded);
  await good.child.exit();
  gateway.mockImplementation(() =>
    Promise.resolve(
      Response.json({ error: { code: "GRANT_CONSUMED" } }, { status: 409 }),
    ),
  );
  expect((await probe(good.url)).json()).toEqual({
    status: 409,
    code: "GRANT_CONSUMED",
  });
  await probe(good.url);
  const [one, two] = gateway.mock.calls;
  expect((one![0] as URL).href).toBe(
    `${env.SVAGRANT_GATEWAY_URL}/api/v1/operations/execute`,
  );
  expect(JSON.parse(one![1]!.body as string)).toEqual({
    workflow_id: workflow,
    operation: "book_appointment",
  });
  const key = (call: typeof one) =>
    (call![1]!.headers as Record<string, string>)["Idempotency-Key"];
  expect(key(one)).not.toBe(key(two));
});

test("LIVE3-09 PRIV-01 no response carries the token or the subject reference", async () => {
  const { begin, post, get, gateway } = bridge();
  const { url, child } = await begin();
  gateway.mockImplementation(() =>
    Promise.resolve(
      Response.json({ token, subject_ref: subject }, { status: 200 }),
    ),
  );
  await child.say(
    { ...created, workflow_id: subject },
    { ...created, token },
    created,
    succeeded,
  );
  child.stderr.write(`${token} ${subject}`);
  const bodies = [
    await post("/demo/runs"),
    await get(url),
    await post(`${url}/probes`, { kind: "extra_claim" }),
    await post(`${url}/stop`),
  ].map((response) => JSON.stringify(response.headers) + response.body);
  for (const body of bodies) {
    expect(body).not.toContain(token);
    expect(body).not.toContain(subject);
  }
});

test("LIVE3-10 closing the bridge ends the agent process", async () => {
  const { app, begin } = bridge();
  const { child } = await begin();
  await app.close();
  expect(child.kill).toHaveBeenCalledOnce();
});

test("LIVE3-11 a run keeps 200 events and the bridge keeps 5 runs", async () => {
  const { begin, get } = bridge();
  const first = await begin();
  await first.child.say(...Array<unknown>(205).fill(created), succeeded);
  await first.child.exit();
  expect((await get(first.url)).json()).toMatchObject({
    next: 200,
    status: "ended",
  });
  for (let count = 0; count < 5; count++) await (await begin()).child.exit();
  expect((await get(first.url)).statusCode).toBe(404);
});

test("LIVE3-12 without a seeded subject nothing starts", async () => {
  const { post, spawnImpl } = bridge({}, resolve(root, "unseeded"));
  const response = await post("/demo/runs");
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual(refusal("NOT_SEEDED"));
  expect(spawnImpl).not.toHaveBeenCalled();
});

test("LIVE3-13 the bridge's fixed sets equal the agent's", () => {
  const source = readFileSync(
    "python/agent/src/svagrant_agent/tools.py",
    "utf8",
  );
  const set = (name: string) => {
    const block = new RegExp(`${name} = frozenset\\(([^)]*?)\\.split\\(\\)`);
    return new Set(
      [...block.exec(source)![1]!.matchAll(/"([^"]*)"/g)]
        .map((match) => match[1])
        .join("")
        .split(" ")
        .filter(Boolean),
    );
  };
  expect(STATES).toEqual(set("STATES"));
  expect(CODES).toEqual(set("CODES"));
  const tools = source.slice(
    source.indexOf("ARGUMENTS: dict"),
    source.indexOf("def tool_schemas"),
  );
  expect(TOOLS).toEqual(
    new Set([...tools.matchAll(/"([a-z_]+)": [A-Z]/g)].map((m) => m[1])),
  );
});

test("LIVE3-14 PRIV-01 dev:up gives the bridge its own variables only", () => {
  const definition = bridgeDefinition(process.cwd(), env);
  expect(definition.url).toBe(origin);
  expect(definition.args).toEqual([
    ".scratch/dev/build/scripts/dev/agent-bridge.mjs",
  ]);
  expect(definition.options.env).toEqual({
    PATH: "runtime-path",
    SystemRoot: "runtime-root",
    SVAGRANT_DEMO_AGENT_URL: origin,
    SVAGRANT_GATEWAY_URL: env.SVAGRANT_GATEWAY_URL,
    SVAGRANT_AGENT_TOKEN: token,
  });
});
