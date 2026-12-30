import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";

import { generateKeyPair } from "jose";
import { afterEach, beforeAll, expect, test } from "vitest";

import { buildWalletAuthApp, type GatewayConfig } from "../src/app.js";
import {
  firstWords,
  loadGuestConfig,
  newGuest,
  numberRange,
  secondWords,
} from "../src/guests.js";
import { seedAccount } from "../src/seed.js";
import { memoryRepository } from "./memory-repository.js";

const sourceKey = "TEST_PRIVATE_WALLET_SOURCE_KEY_9F2C";
const serviceToken = `sgw_${randomBytes(32).toString("base64url")}`;
let signingKey: GatewayConfig["signingKey"];
beforeAll(async () => {
  signingKey = (await generateKeyPair("ES256")).privateKey;
});

const apps: ReturnType<typeof buildWalletAuthApp>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

interface Guest {
  persona: string;
  profile_id: string;
  password: string;
}

function harness(
  options: {
    limit?: number;
    rateLimit?: boolean;
    off?: boolean;
    gatewayStatus?: number;
  } = {},
) {
  let now = new Date("2026-12-04T00:00:00Z");
  const memory = memoryRepository();
  const calls: { url: string; init: RequestInit }[] = [];
  const offered: string[] = [];
  const offerBodies: unknown[] = [];
  const logs: string[] = [];
  const app = buildWalletAuthApp({
    repository: memory.repository,
    sourceKey,
    now: () => now,
    rateLimit: options.rateLimit ?? false,
    ...(options.off ? {} : { guests: { limit: options.limit ?? 200 } }),
    logStream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs.push(chunk.toString());
        callback();
      },
    }),
    gateway: {
      signingKey,
      kid: "wallet-auth",
      gatewayUrl: "http://gateway.svagrant.localhost",
      serviceToken,
      fetch: ((input: URL, init: RequestInit) => {
        calls.push({ url: input.toString(), init });
        return Promise.resolve(
          Response.json(
            { status: "READY" },
            { status: options.gatewayStatus ?? 201 },
          ),
        );
      }) as typeof fetch,
    },
    issuer: {
      url: "https://issuer.synthetic.test",
      offerSecret: "x".repeat(32),
      fetch: ((_input: URL, init: RequestInit) => {
        offerBodies.push(JSON.parse(init.body as string));
        offered.push(
          (JSON.parse(init.body as string) as { profile_id: string })
            .profile_id,
        );
        return Promise.resolve(
          Response.json(
            { pre_authorized_code: "C".repeat(43), expires_in: 300 },
            { status: 201 },
          ),
        );
      }) as typeof fetch,
    },
  });
  apps.push(app);
  const post = (url: string, payload: object, token?: string) =>
    app.inject({
      method: "POST",
      url,
      payload,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  async function guest() {
    const response = await post("/v1/guests", {});
    expect(response.statusCode).toBe(201);
    return response.json<{ expires_at: string; people: Guest[] }>();
  }
  const signIn = (person: Guest, password = person.password) =>
    post("/v1/sessions", { profileId: person.profile_id, password });
  return {
    app,
    memory,
    calls,
    offered,
    offerBodies,
    logs,
    post,
    guest,
    signIn,
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
  };
}

test("H3-GUEST a visitor gets two private practice people for 24 hours, registered at the gateway", async () => {
  const h = harness();
  const copy = await h.guest();
  expect(copy.expires_at).toBe("2026-12-05T00:00:00.000Z");
  expect(copy.people.map((p) => p.persona)).toEqual(["meera", "tara"]);
  for (const person of copy.people) {
    expect(person.profile_id).toMatch(
      new RegExp(`^${person.persona}-[0-9a-f]{24}$`),
    );
    expect(person.password).toMatch(/^[a-z]+-[a-z]+-[0-9]{9}$/);
    expect((await h.signIn(person)).statusCode).toBe(201);
  }
  const accounts = [...h.memory.accounts.values()];
  expect(JSON.stringify(accounts)).not.toContain(copy.people[0]!.password);
  expect(h.logs.join("")).not.toContain(copy.people[0]!.password);
  expect(h.calls.map((c) => c.url)).toEqual([
    "http://gateway.svagrant.localhost/api/v1/wallet/accounts",
    "http://gateway.svagrant.localhost/api/v1/wallet/accounts",
  ]);
  expect(h.calls[0]!.init.headers).toMatchObject({
    authorization: `Bearer ${serviceToken}`,
  });
  expect(JSON.parse(h.calls[0]!.init.body as string)).toEqual({
    account_ref: accounts[0]!.id,
    guest_expires_at: copy.expires_at,
  });
});

test("H3-GUEST a generated password holds at least 40 bits", () => {
  const bits =
    Math.log2(new Set(firstWords).size) +
    Math.log2(new Set(secondWords).size) +
    Math.log2(numberRange[1] - numberRange[0]);
  expect(bits).toBeGreaterThanOrEqual(40);
  expect(newGuest("meera").password).not.toBe(newGuest("meera").password);
});

test("H3-GUEST guests are off unless switched on, and unknown fields are refused", async () => {
  expect((await harness({ off: true }).post("/v1/guests", {})).statusCode).toBe(
    404,
  );
  expect(loadGuestConfig({})).toBeUndefined();
  expect(loadGuestConfig({ SVAGRANT_GUESTS: "1" })).toBeUndefined();
  expect(loadGuestConfig({ SVAGRANT_GUESTS: "on" })).toEqual({ limit: 200 });
  expect(() =>
    loadGuestConfig({
      SVAGRANT_GUESTS: "on",
      SVAGRANT_GUEST_LIMIT: "many",
    }),
  ).toThrow("SVAGRANT_GUEST_LIMIT");
  const h = harness();
  const response = await h.post("/v1/guests", { persona: "meera" });
  expect(response.statusCode).toBe(400);
  expect(h.memory.accounts.size).toBe(0);
});

test("H3-GUEST the cap of live copies answers DEMO_BUSY until one ends", async () => {
  const h = harness({ limit: 1 });
  await h.guest();
  const refused = await h.post("/v1/guests", {});
  expect(refused.statusCode).toBe(503);
  expect(refused.json()).toEqual({ error: "DEMO_BUSY" });
  expect(h.memory.accounts.size).toBe(2);
  h.advance(24 * 60 * 60 * 1000);
  await h.guest();
});

test("H3-GUEST no guest is returned when the gateway refuses, and the copy does not hold a place", async () => {
  const h = harness({ limit: 1, gatewayStatus: 500 });
  for (let i = 0; i < 2; i++) {
    const response = await h.post("/v1/guests", {});
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: "UPSTREAM_ERROR" });
  }
});

test("AUTH a practice account that ended cannot sign in and its sessions stop: GUEST_ENDED only after proof", async () => {
  const h = harness();
  const [meera] = (await h.guest()).people;
  h.advance(24 * 60 * 60 * 1000 - 60_000);
  const token = (await h.signIn(meera!)).json<{ token: string }>().token;
  h.advance(60_000);

  const wrong = await h.signIn(meera!, "not-the-password");
  expect(wrong.json()).toEqual({ error: "AUTHENTICATION_FAILED" });
  h.advance(10_000);
  const signIn = await h.signIn(meera!);
  expect(signIn.statusCode).toBe(401);
  expect(signIn.json()).toEqual({ error: "GUEST_ENDED" });

  const headers = { authorization: `Bearer ${token}` };
  for (const [method, url] of [
    ["GET", "/v1/sessions/current"],
    ["DELETE", "/v1/sessions/current"],
    ["POST", "/v1/sessions/reauth"],
    ["POST", "/v1/credential-offers"],
    [
      "POST",
      "/v1/approval-requests/00000000-0000-4000-8000-000000000000/approve",
    ],
  ] as const) {
    const response = await h.app.inject({
      method,
      url,
      headers,
      ...(url.endsWith("reauth")
        ? { payload: { password: meera!.password } }
        : method === "POST"
          ? { payload: {} }
          : {}),
    });
    expect([url, response.statusCode, response.json()]).toEqual([
      url,
      401,
      { error: "GUEST_ENDED" },
    ]);
  }
  for (const [method, url] of [
    ["POST", "/v1/gateway-assertions"],
    ["GET", "/v1/consents/pending"],
  ] as const) {
    const response = await h.app.inject({ method, url, headers });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: "GUEST_ENDED" } });
  }
  expect(h.offered).toEqual([]);
  const stranger = await h.app.inject({
    method: "GET",
    url: "/v1/sessions/current",
    headers: { authorization: `Bearer ${"A".repeat(43)}` },
  });
  expect(stranger.json()).toEqual({ error: "SESSION_INVALID" });
});

test("H3-GUEST an offer names the persona, at most 5 an hour for one account", async () => {
  const h = harness();
  const [meera, tara] = (await h.guest()).people;
  async function ready(person: Guest) {
    const token = (await h.signIn(person)).json<{ token: string }>().token;
    const reauth = await h.post(
      "/v1/sessions/reauth",
      { password: person.password },
      token,
    );
    expect(reauth.statusCode).toBe(204);
    return token;
  }
  const token = await ready(meera!);
  for (let i = 0; i < 5; i++)
    expect((await h.post("/v1/credential-offers", {}, token)).statusCode).toBe(
      201,
    );
  const refused = await h.post("/v1/credential-offers", {}, token);
  expect(refused.statusCode).toBe(429);
  expect(refused.json()).toEqual({ error: "RATE_LIMITED" });
  expect(refused.headers["retry-after"]).toBe("3600");
  const other = await ready(tara!);
  expect((await h.post("/v1/credential-offers", {}, other)).statusCode).toBe(
    201,
  );
  expect(h.offered).toEqual([
    "meera",
    "meera",
    "meera",
    "meera",
    "meera",
    "tara",
  ]);
});

async function reauthed(
  h: ReturnType<typeof harness>,
  profileId: string,
  password: string,
) {
  const token = (await h.post("/v1/sessions", { profileId, password })).json<{
    token: string;
  }>().token;
  expect(
    (await h.post("/v1/sessions/reauth", { password }, token)).statusCode,
  ).toBe(204);
  return token;
}

test("H3-STOPPED a practice copy gets an offer for an expired credential, within the same limit", async () => {
  const h = harness();
  const [meera] = (await h.guest()).people;
  const token = await reauthed(h, meera!.profile_id, meera!.password);
  const offer = await h.post("/v1/credential-offers", { expired: true }, token);
  expect(offer.statusCode).toBe(201);
  const holder_ref = expect.stringMatching(/^[0-9a-f]{64}$/) as string;
  expect(h.offerBodies).toEqual([
    { profile_id: "meera", holder_ref, expired: true },
  ]);
  for (let i = 0; i < 4; i++)
    expect((await h.post("/v1/credential-offers", {}, token)).statusCode).toBe(
      201,
    );
  expect(h.offerBodies[1]).toEqual({ profile_id: "meera", holder_ref });
  expect(
    (await h.post("/v1/credential-offers", { expired: true }, token))
      .statusCode,
  ).toBe(429);
});

test("H3-STOPPED a real account gets no expired offer and the field takes nothing else", async () => {
  const h = harness();
  await seedAccount(h.memory.repository, "meera", "seed-password");
  const real = await reauthed(h, "meera", "seed-password");
  const refused = await h.post(
    "/v1/credential-offers",
    { expired: true },
    real,
  );
  expect(refused.statusCode).toBe(404);
  const [guest] = (await h.guest()).people;
  const token = await reauthed(h, guest!.profile_id, guest!.password);
  for (const payload of [
    { expired: false },
    { expired: "true" },
    { expired: true, persona: "tara" },
  ])
    expect(
      (await h.post("/v1/credential-offers", payload, token)).statusCode,
    ).toBe(400);
  expect(h.offered).toEqual([]);
});

test("the seeded accounts keep their persona", async () => {
  const h = harness();
  await seedAccount(h.memory.repository, "meera", "seed-password");
  expect((await h.memory.repository.findAccount("meera"))!.persona).toBe(
    "meera",
  );
});

test("H3-LIMITS guests are 10 an hour and sign-in 10 a minute for one address", async () => {
  const h = harness({ rateLimit: true });
  for (let i = 0; i < 10; i++) await h.guest();
  const refused = await h.post("/v1/guests", {});
  expect(refused.statusCode).toBe(429);
  expect(refused.json()).toEqual({ error: "RATE_LIMITED" });
  expect(refused.headers["retry-after"]).toBe("3600");
  for (let i = 0; i < 10; i++)
    expect(
      (await h.post("/v1/sessions", { profileId: "x", password: "y" }))
        .statusCode,
    ).toBe(401);
  expect(
    (await h.post("/v1/sessions", { profileId: "x", password: "y" }))
      .statusCode,
  ).toBe(429);
});
