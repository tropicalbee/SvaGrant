import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";

import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, expect, test } from "vitest";

import { buildRunnerApp, type RunnerOptions } from "../src/app.js";

const agentToken = `sga_${randomBytes(32).toString("base64url")}`;
const gateway = "http://gateway.svagrant.localhost:3000";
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

interface Call {
  path: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}
type Answer = [number, unknown];

// The gateway's ordinary answers; a test replaces one to make it fail.
function ordinary(path: string): Answer {
  if (path === "/api/v1/workflows") return [201, { workflow_id: randomUUID() }];
  if (path === "/api/v1/delegations/request")
    return [201, { grant_id: randomUUID() }];
  if (path === "/api/v1/consents/request")
    return [201, { request_id: randomUUID() }];
  return [200, {}];
}

function harness(overrides: Partial<RunnerOptions> = {}) {
  let current = now;
  const calls: Call[] = [];
  const logs: string[] = [];
  const answers: { next: (path: string) => Answer } = { next: ordinary };
  const app = buildRunnerApp({
    gatewayPublicJwk: publicJwk,
    gatewayUrl: gateway,
    agentToken,
    python: "python",
    cwd: ".",
    agentEnv: {},
    runLimit: 4,
    runsPerDay: 300,
    now: () => current,
    rateLimit: false,
    spawnImpl: () => {
      throw new Error("a demonstration starts no agent process");
    },
    fetchImpl: ((input: URL, init: RequestInit) => {
      calls.push({
        path: input.pathname,
        body: JSON.parse(init.body as string) as Record<string, unknown>,
        headers: init.headers as Record<string, string>,
      });
      const [status, body] = answers.next(input.pathname);
      return Promise.resolve(Response.json(body, { status }));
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
  const post = (url: string, bearer: string | undefined, payload: object) =>
    app.inject({
      method: "POST",
      url,
      payload,
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    });
  async function begin(claims: Record<string, unknown> = {}) {
    const response = await post("/demonstrations", await ticket(claims), {});
    expect(response.statusCode).toBe(201);
    return response.json<{
      demonstration_id: string;
      demonstration_token: string;
      workflow_id: string;
      grant_id: string;
    }>();
  }
  type Demonstration = Awaited<ReturnType<typeof begin>>;
  const attempt = (demo: Demonstration, payload: object) =>
    post(
      `/demonstrations/${demo.demonstration_id}/attempts`,
      demo.demonstration_token,
      payload,
    );
  const end = (demo: Demonstration) =>
    post(
      `/demonstrations/${demo.demonstration_id}/end`,
      demo.demonstration_token,
      {},
    );
  return {
    app,
    calls,
    logs,
    answers,
    post,
    begin,
    attempt,
    end,
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function ticket(claims: Record<string, unknown> = {}) {
  return new SignJWT({
    iss: "svagrant-gateway",
    aud: "agent-runner",
    sub: randomUUID(),
    jti: randomUUID(),
    purpose: "demonstration",
    exp: now.getTime() / 1000 + 60,
    ...claims,
  })
    .setProtectedHeader({ alg: "ES256", typ: "run-ticket+jwt" })
    .sign(privateKey);
}
const code = (response: { json: () => unknown }) =>
  (response.json() as { error: { code: string } }).error.code;

test("H3-STOPPED a demonstration makes a marked workflow for the ticket's person and asks to book", async () => {
  const h = harness();
  const subject = randomUUID();
  const demo = await h.begin({ sub: subject });
  expect(demo.demonstration_token).toMatch(/^sgd_[A-Za-z0-9_-]{43}$/);
  expect(h.calls.map((call) => [call.path, call.body])).toEqual([
    [
      "/api/v1/workflows",
      {
        subject_ref: subject,
        service_id: "demo-hospital",
        operation: "book_appointment",
        demonstration: true,
      },
    ],
    [
      "/api/v1/delegations/request",
      {
        workflow_id: demo.workflow_id,
        operation: "book_appointment",
        purpose: "patient_registration",
      },
    ],
  ]);
  for (const call of h.calls) {
    expect(call.headers.authorization).toBe(`Bearer ${agentToken}`);
    expect(call.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  }
  const logged = h.logs.join("");
  expect(logged).not.toContain(subject);
  expect(logged).not.toContain(demo.demonstration_token);
});

test("H3-STOPPED a wrong, used or old ticket starts nothing, and each route takes only its own purpose", async () => {
  const h = harness();
  const used = await ticket();
  expect((await h.post("/demonstrations", used, {})).statusCode).toBe(201);
  h.calls.length = 0;
  for (const bearer of [
    used,
    undefined,
    "nonsense",
    await ticket({ purpose: "book_appointment" }),
    await ticket({
      purpose: "issue_attendant_pass",
      workflow_id: randomUUID(),
    }),
    await ticket({ workflow_id: randomUUID() }),
    await ticket({ exp: now.getTime() / 1000 - 1 }),
    await ticket({ aud: "demo-hospital" }),
  ])
    expect((await h.post("/demonstrations", bearer, {})).statusCode).toBe(401);
  const run = await h.post("/runs", await ticket(), {});
  expect(run.statusCode).toBe(401);
  expect(h.calls).toEqual([]);
});

test("H3-STOPPED the wrong calls are fixed here and the caller adds nothing", async () => {
  const h = harness();
  const demo = await h.begin();
  h.calls.length = 0;
  h.answers.next = () => [422, { error: { code: "VALIDATION_ERROR" } }];
  const extra = await h.attempt(demo, { kind: "extra_detail" });
  expect(extra.statusCode).toBe(200);
  expect(extra.json()).toEqual({ status: 422, code: "VALIDATION_ERROR" });
  h.answers.next = () => [403, { error: { code: "GRANT_REQUIRED" } }];
  expect((await h.attempt(demo, { kind: "go_on" })).json()).toEqual({
    status: 403,
    code: "GRANT_REQUIRED",
  });
  const request = randomUUID();
  h.answers.next = () => [201, { request_id: request, nonce: "secret" }];
  expect((await h.attempt(demo, { kind: "go_on" })).json()).toEqual({
    status: 201,
    code: null,
    request_id: request,
  });
  // A code outside the fixed list is not passed on.
  h.answers.next = () => [418, { error: { code: "Meera Sharma" } }];
  expect((await h.attempt(demo, { kind: "go_on" })).json()).toEqual({
    status: 418,
    code: null,
  });
  const plain = {
    workflow_id: demo.workflow_id,
    operation: "book_appointment",
  };
  expect(h.calls.map((call) => [call.path, call.body])).toEqual([
    [
      "/api/v1/consents/request",
      {
        ...plain,
        requested_claims: ["full_name", "date_of_birth", "residential_address"],
      },
    ],
    ["/api/v1/consents/request", plain],
    ["/api/v1/consents/request", plain],
    ["/api/v1/consents/request", plain],
  ]);
  h.calls.length = 0;
  for (const payload of [
    {},
    { kind: "book" },
    { kind: "go_on", operation: "issue_attendant_pass" },
  ])
    expect((await h.attempt(demo, payload)).statusCode).toBe(422);
  expect(
    (await h.post("/demonstrations", await ticket(), { kind: "go_on" }))
      .statusCode,
  ).toBe(422);
  expect(
    (
      await h.post(
        `/demonstrations/${demo.demonstration_id}/end`,
        demo.demonstration_token,
        { workflow_id: randomUUID() },
      )
    ).statusCode,
  ).toBe(422);
  expect(h.calls).toEqual([]);
});

test("H3-STOPPED another person's token and an unknown demonstration look the same", async () => {
  const h = harness();
  const mine = await h.begin();
  const theirs = await h.begin();
  h.calls.length = 0;
  for (const [id, token] of [
    [mine.demonstration_id, theirs.demonstration_token],
    [randomUUID(), mine.demonstration_token],
  ])
    for (const [route, payload] of [
      ["attempts", { kind: "go_on" }],
      ["end", {}],
    ] as const) {
      const response = await h.post(
        `/demonstrations/${id}/${route}`,
        token,
        payload,
      );
      expect(response.statusCode).toBe(404);
      expect(code(response)).toBe("NOT_FOUND");
    }
  expect(h.calls).toEqual([]);
});

test("H3-STOPPED end cancels the workflow, can be repeated, and nothing more is sent", async () => {
  const h = harness();
  const demo = await h.begin();
  h.calls.length = 0;
  for (let i = 0; i < 2; i++) {
    const response = await h.end(demo);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ENDED" });
  }
  const after = await h.attempt(demo, { kind: "go_on" });
  expect(after.statusCode).toBe(409);
  expect(code(after)).toBe("DEMONSTRATION_ENDED");
  expect(h.calls.map((call) => call.path)).toEqual([
    `/api/v1/workflows/${demo.workflow_id}/cancel`,
  ]);
});

test("H3-STOPPED a cancel that fails is not reported as ended; nothing to cancel counts as ended", async () => {
  const h = harness();
  const demo = await h.begin();
  h.answers.next = () => [500, { error: { code: "INTERNAL_ERROR" } }];
  const failed = await h.end(demo);
  expect(failed.statusCode).toBe(502);
  h.answers.next = () => [409, { error: { code: "CONFLICT" } }];
  expect((await h.end(demo)).json()).toEqual({ status: "ENDED" });
});

test("H3-STOPPED a second demonstration ends the first one first", async () => {
  const h = harness();
  const sub = randomUUID();
  const first = await h.begin({ sub });
  h.calls.length = 0;
  const second = await h.begin({ sub });
  expect(h.calls.map((call) => call.path)).toEqual([
    `/api/v1/workflows/${first.workflow_id}/cancel`,
    "/api/v1/workflows",
    "/api/v1/delegations/request",
  ]);
  expect((await h.attempt(first, { kind: "go_on" })).statusCode).toBe(404);
  expect((await h.attempt(second, { kind: "go_on" })).statusCode).toBe(200);

  // The old one could not be ended: no second one is started beside it.
  h.calls.length = 0;
  h.answers.next = () => [500, {}];
  const refused = await h.post("/demonstrations", await ticket({ sub }), {});
  expect(refused.statusCode).toBe(502);
  expect(h.calls.map((call) => call.path)).toEqual([
    `/api/v1/workflows/${second.workflow_id}/cancel`,
  ]);
});

test("H3-STOPPED the gateway's refusal of the person is 404, and a half-made one is cancelled", async () => {
  const h = harness();
  h.answers.next = () => [404, { error: { code: "NOT_FOUND" } }];
  const real = await h.post("/demonstrations", await ticket(), {});
  expect(real.statusCode).toBe(404);
  const workflow = randomUUID();
  h.calls.length = 0;
  h.answers.next = (path) =>
    path === "/api/v1/workflows"
      ? [201, { workflow_id: workflow }]
      : path === "/api/v1/delegations/request"
        ? [500, {}]
        : [200, {}];
  const half = await h.post("/demonstrations", await ticket(), {});
  expect(half.statusCode).toBe(502);
  expect(h.calls.at(-1)!.path).toBe(`/api/v1/workflows/${workflow}/cancel`);
});

test("H3-STOPPED two starts at once for one person make one demonstration", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const paths: string[] = [];
  const subjects: unknown[] = [];
  const h = harness({
    // Only the first call is held, so a second start cannot hang the test.
    fetchImpl: (async (input: URL, init: RequestInit) => {
      paths.push(input.pathname);
      if (input.pathname === "/api/v1/workflows")
        subjects.push(
          (JSON.parse(init.body as string) as { subject_ref: string })
            .subject_ref,
        );
      if (paths.length === 1) await gate;
      const [status, body] = ordinary(input.pathname);
      return Response.json(body, { status });
    }) as typeof fetch,
  });
  const sub = randomUUID();
  const start = async (person: string) =>
    h.post("/demonstrations", await ticket({ sub: person }), {});
  // inject sends nothing until it is awaited or given a then.
  const first = start(sub).then((response) => response);
  await expect.poll(() => paths.length).toBe(1);
  const second = await start(sub);
  expect(second.statusCode).toBe(409);
  expect(code(second)).toBe("RUN_ACTIVE");
  expect((await start(randomUUID())).statusCode).toBe(201);
  release();
  expect((await first).statusCode).toBe(201);
  expect(subjects.filter((value) => value === sub)).toHaveLength(1);
  expect((await start(sub)).statusCode).toBe(201);
});

test("H3-STOPPED a demonstration is over after 15 minutes", async () => {
  const h = harness();
  const demo = await h.begin();
  h.advance(15 * 60 * 1000);
  h.calls.length = 0;
  const late = await h.attempt(demo, { kind: "go_on" });
  expect(late.statusCode).toBe(409);
  expect(h.calls).toEqual([]);
});

test("H3-STOPPED a demonstration counts towards the daily cap, not towards the running agents", async () => {
  const h = harness({ runLimit: 0, runsPerDay: 1 });
  await h.begin();
  const refused = await h.post("/demonstrations", await ticket(), {});
  expect(refused.statusCode).toBe(503);
  expect(code(refused)).toBe("DEMO_BUSY");
});

test("H3-STOPPED starting and attempting count towards the write limit", async () => {
  const h = harness({ rateLimit: true });
  const demo = await h.begin();
  for (let i = 0; i < 19; i++)
    expect((await h.attempt(demo, { kind: "go_on" })).statusCode).toBe(200);
  const limited = await h.attempt(demo, { kind: "go_on" });
  expect(limited.statusCode).toBe(429);
});
