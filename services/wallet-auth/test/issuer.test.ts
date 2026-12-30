import { createHmac } from "node:crypto";
import { Writable } from "node:stream";

import { afterEach, beforeAll, expect, test } from "vitest";

import { buildWalletAuthApp } from "../src/app.js";
import { hashPassword } from "../src/passwords.js";
import { memoryRepository } from "./memory-repository.js";

const password = "TEST_PRIVATE_ISS_AUTH_PASSWORD";
const secret = "TEST_PRIVATE_OFFER_SECRET_" + "x".repeat(32);
const code = "C".repeat(43);
const issuerUrl = "https://issuer.synthetic.test";
type App = ReturnType<typeof buildWalletAuthApp>;
const apps: App[] = [];
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hashPassword(password);
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function harness(transport?: typeof fetch) {
  let now = new Date("2026-12-04T00:00:00Z");
  const memory = memoryRepository();
  for (const profile of ["meera", "tara"])
    await memory.repository.createAccount(profile, passwordHash);
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  let logs = "";
  const options = {
    repository: memory.repository,
    sourceKey: "TEST_PRIVATE_ISSUER_SOURCE_KEY_6B90",
    now: () => now,
    issuer: {
      url: issuerUrl,
      offerSecret: secret,
      fetch: (async (input, init) => {
        calls.push({
          url: input instanceof Request ? input.url : input.toString(),
          init,
        });
        return transport
          ? transport(input, init)
          : new Response(
              JSON.stringify({ pre_authorized_code: code, expires_in: 300 }),
              { status: 201, headers: { "content-type": "application/json" } },
            );
      }) as typeof fetch,
    },
    logStream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs += chunk.toString();
        callback();
      },
    }),
  };
  const app = buildWalletAuthApp(options);
  apps.push(app);
  async function login(profileId = "meera") {
    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      payload: { profileId, password },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ token: string }>().token;
  }
  async function reauth(token: string) {
    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions/reauth",
      headers: { authorization: `Bearer ${token}` },
      payload: { password },
    });
    expect(response.statusCode).toBe(204);
  }
  return {
    app,
    calls,
    memory,
    login,
    reauth,
    advance: (milliseconds: number) => {
      now = new Date(now.getTime() + milliseconds);
    },
    logs: () => logs,
  };
}
function offer(
  app: App,
  token?: string,
  payload: Record<string, unknown> = {},
) {
  return app.inject({
    method: "POST",
    url: "/v1/credential-offers",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload,
  });
}

test("ISS-AUTH-20_CONS-04_no_session_cannot_obtain_offer", async () => {
  const h = await harness();
  const response = await offer(h.app);
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: "AUTHENTICATION_FAILED" });
  expect(h.calls).toEqual([]);
});

test.each(["never", "stale"])(
  "ISS-AUTH-21_CONS-05_offer_requires_fresh_reauth_%s",
  async (kind) => {
    const h = await harness();
    const token = await h.login();
    if (kind === "stale") {
      await h.reauth(token);
      h.advance(300001);
    }
    const response = await offer(h.app, token);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "REAUTH_REQUIRED" });
    expect(h.calls).toEqual([]);
  },
);

test("ISS-AUTH-22_CONS-04_fresh_reauth_obtains_only_own_profile_offer", async () => {
  const h = await harness();
  const token = await h.login();
  await h.login("tara");
  await h.reauth(token);
  const response = await offer(h.app, token);
  expect(response.statusCode).toBe(201);
  expect(response.json()).toEqual({
    pre_authorized_code: code,
    expires_in: 300,
  });
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]!.url).toBe(`${issuerUrl}/offers`);
  expect(h.calls[0]!.init).toMatchObject({
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
    },
  });
  expect(h.calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
  const account = await h.memory.repository.findAccount("meera");
  expect(JSON.parse(h.calls[0]!.init!.body as string)).toEqual({
    profile_id: "meera",
    holder_ref: createHmac("sha256", secret)
      .update(`offer-holder:${account!.id}`)
      .digest("hex"),
  });
  for (const value of [secret, token, code, password])
    expect(h.logs()).not.toContain(value);
});

test("ISSUE-082 PRIV-07_each_account_has_its_own_opaque_holder_value", async () => {
  const h = await harness();
  for (const profile of ["meera", "tara", "meera"]) {
    const token = await h.login(profile);
    await h.reauth(token);
    expect((await offer(h.app, token)).statusCode).toBe(201);
  }
  const bodies = h.calls.map((call) => call.init!.body as string);
  const refs = bodies.map(
    (body) => (JSON.parse(body) as { holder_ref: string }).holder_ref,
  );
  for (const ref of refs) expect(ref).toMatch(/^[0-9a-f]{64}$/);
  expect(refs[0]).toBe(refs[2]);
  expect(refs[0]).not.toBe(refs[1]);
  for (const profile of ["meera", "tara"]) {
    const { id } = (await h.memory.repository.findAccount(profile))!;
    for (const body of bodies) {
      expect(body).not.toContain(id);
      expect(body).not.toContain(id.replaceAll("-", ""));
    }
  }
  for (const ref of refs) expect(h.logs()).not.toContain(ref);
});

test("ISS-AUTH-23_CONS-05_body_cannot_select_another_adult_profile", async () => {
  const h = await harness();
  const token = await h.login();
  await h.reauth(token);
  const response = await offer(h.app, token, { profile_id: "tara" });
  expect(response.statusCode).toBe(400);
  expect(h.calls).toEqual([]);
});

test.each(["reject", "redirected", "status"])(
  "ISS-AUTH-24_PRIV-07_issuer_redirect_is_refused_%s",
  async (kind) => {
    const h = await harness(() => {
      if (kind === "reject") return Promise.reject(new TypeError("redirect"));
      const response = new Response(
        JSON.stringify({ pre_authorized_code: code, expires_in: 300 }),
        {
          status: kind === "status" ? 302 : 201,
          headers: {
            "content-type": "application/json",
            location: "https://foreign.test",
          },
        },
      );
      if (kind === "redirected")
        Object.defineProperty(response, "redirected", { value: true });
      return Promise.resolve(response);
    });
    const token = await h.login();
    await h.reauth(token);
    const response = await offer(h.app, token);
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: "ISSUER_UNAVAILABLE" });
    expect(h.calls).toHaveLength(1);
  },
);

test("ISS-AUTH-25_PRIV-07_issuer_timeout_is_fixed_502", async () => {
  const h = await harness(() =>
    Promise.reject(new DOMException("TEST_PRIVATE_TIMEOUT", "TimeoutError")),
  );
  const token = await h.login();
  await h.reauth(token);
  const response = await offer(h.app, token);
  expect(response.statusCode).toBe(502);
  expect(response.json()).toEqual({ error: "ISSUER_UNAVAILABLE" });
  expect(h.calls).toHaveLength(1);
  expect(h.logs()).not.toContain("TEST_PRIVATE_TIMEOUT");
});

test.each(["header", "stream"])(
  "ISS-AUTH-26_PRIV-07_oversize_issuer_body_is_refused_%s",
  async (kind) => {
    const h = await harness(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            pre_authorized_code: code,
            expires_in: 300,
            excess: "x".repeat(4096),
          }),
          {
            status: 201,
            headers: {
              "content-type": "application/json",
              ...(kind === "header" ? { "content-length": "5000" } : {}),
            },
          },
        ),
      ),
    );
    const token = await h.login();
    await h.reauth(token);
    const response = await offer(h.app, token);
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: "ISSUER_UNAVAILABLE" });
  },
);

test("ISS-AUTH-27_VC-11_issuer_configuration_fails_closed", async () => {
  const { loadIssuerConfig } = await import("../src/config.js");
  const env = {
    SVAGRANT_ISSUER_URL: issuerUrl,
    SVAGRANT_ISSUER_OFFER_SECRET: secret,
  };
  expect(loadIssuerConfig(env)).toEqual({
    url: `${issuerUrl}/`,
    offerSecret: secret,
  });
  for (const invalid of [
    { ...env, SVAGRANT_ISSUER_OFFER_SECRET: undefined },
    { ...env, SVAGRANT_ISSUER_OFFER_SECRET: "short" },
    { ...env, SVAGRANT_ISSUER_URL: undefined },
    { ...env, SVAGRANT_ISSUER_URL: "file:///private" },
    { ...env, SVAGRANT_ISSUER_URL: "https://user:password@issuer.test" },
  ])
    expect(() => loadIssuerConfig(invalid)).toThrow(
      "Invalid wallet-auth issuer configuration",
    );
});
