import { IDBFactory } from "fake-indexeddb";
import { WalletStore } from "@svagrant/wallet-core";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createLiveSession, type LiveSession, type Snapshot } from "./client";
import {
  fakeBackend,
  ids,
  ORIGIN,
  PASSWORD,
  refuse,
  secrets,
  SLOT,
} from "./fake-backend";

const gatewayApi = "/svc/gateway/api/v1";
const delegation = `POST ${gatewayApi}/citizen/delegations/${ids.grant}/approve`;
const operation = `POST ${gatewayApi}/citizen/operations/${ids.operation}/approve`;
const decision = `POST /svc/wallet/v1/consents/${ids.request}/decision`;
const presentation = "POST /svc/hospital/verifications/presentations";
const reissue = `POST /svc/wallet/v1/consents/${ids.request}/challenge`;
const offline = () => Promise.reject(new TypeError("offline"));
const reauth = "POST /svc/wallet/v1/sessions/reauth";
const run = `/svc/agent/demo/runs/${ids.run}`;
const logout = [
  "DELETE /svc/gateway/api/v1/citizen-sessions/current",
  "DELETE /svc/wallet/v1/sessions/current",
];

const intent = {
  department: "TEST_PRIVATE_department",
  slot: SLOT,
  reason: "TEST_PRIVATE_reason",
};

type Answers = Partial<
  Record<Snapshot["phase"], (live: LiveSession, seen: Snapshot) => void>
>;

const meera: Answers = {
  locked: (live) => live.unlock(PASSWORD),
  ready: (live) => live.ask(),
  permission: (live) => live.permit(true),
  form: (live) => live.sendForm(intent),
  waiting: (live) => live.allow(PASSWORD),
  confirm: (live) => live.confirm(true),
  reauth: (live) => live.reauth(PASSWORD),
};

const sessions: LiveSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((live) => live.dispose()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Runs a session, answering each question, until it ends one way or another.
async function play(
  backend = fakeBackend(),
  answers: Answers = {},
  stores: WalletStore[] = [],
) {
  const openStore = vi.fn((databaseName: string) => {
    const store = new WalletStore({
      databaseName,
      indexedDB: new IDBFactory(),
    });
    stores.push(store);
    return store;
  });
  const live = createLiveSession({
    fetch: backend.fetch,
    origin: ORIGIN,
    sleep: () => new Promise((resolve) => setTimeout(resolve, 0)),
    openStore,
  });
  sessions.push(live);
  const seen: Snapshot[] = [];
  const script = { ...meera, ...answers };
  const react = (snapshot: Snapshot) => {
    seen.push(snapshot);
    if (!snapshot.busy) script[snapshot.phase]?.(live, snapshot);
  };
  live.subscribe(react);
  react(live.snapshot());
  await live.finished;
  return { live, backend, seen, openStore, stores, last: live.snapshot() };
}

describe("live run", { timeout: 60000 }, () => {
  test("LIVE4-01 the calls follow family.mts, with exact requests", async () => {
    const { backend, last, openStore } = await play();

    expect(backend.problems).toEqual([]);
    expect(last).toMatchObject({
      phase: "done",
      step: 10,
      error: null,
      visit: { department: intent.department, slot: SLOT },
    });
    expect(openStore).toHaveBeenCalledWith("svagrant-wallet-dev-issuer-test");
    expect(backend.keys()).toEqual([
      "GET /svc/issuer/.well-known/jwks.json",
      "POST /svc/wallet/v1/sessions",
      reauth,
      "POST /svc/wallet/v1/gateway-assertions",
      `POST ${gatewayApi}/citizen-sessions`,
      reauth,
      "POST /svc/wallet/v1/credential-offers",
      "POST /token",
      "POST /credentials",
      "POST /svc/agent/demo/runs",
      `GET ${run}`,
      `GET ${gatewayApi}/citizen/delegations/${ids.grant}`,
      delegation,
      `POST ${gatewayApi}/citizen/workflows/${ids.workflow}/intent-input`,
      "GET /svc/hospital/intents/slots",
      "POST /svc/hospital/intents",
      `GET ${run}`,
      "GET /svc/wallet/v1/consents/pending",
      reauth,
      "POST /svc/wallet/v1/gateway-assertions",
      `POST ${gatewayApi}/citizen-sessions`,
      decision,
      presentation,
      `GET ${gatewayApi}/citizen/workflows/${ids.workflow}`,
      operation,
      `GET ${run}`,
    ]);

    const body = backend.calls.find((call) => call.key === presentation)!
      .body as { presentation: string };
    const parts = body.presentation.split("~");
    const disclosed = parts
      .slice(1, -1)
      .map(
        (part) =>
          (
            JSON.parse(Buffer.from(part, "base64url").toString()) as string[]
          )[1],
      );
    expect(disclosed.sort()).toEqual(["date_of_birth", "full_name"]);
    const binding = JSON.parse(
      Buffer.from(parts.at(-1)!.split(".")[1]!, "base64url").toString(),
    ) as Record<string, unknown>;
    expect(binding).toMatchObject({
      aud: "demo-hospital",
      nonce: secrets.nonce,
    });
  });

  test("LIVE4-02 Not now at the permission approves nothing and stops the run", async () => {
    const { backend, last } = await play(fakeBackend(), {
      permission: (live) => live.permit(false),
    });
    expect(last).toMatchObject({ phase: "unpermitted", step: 2 });
    expect(backend.count(delegation)).toBe(0);
    expect(backend.count(`POST ${run}/stop`)).toBe(1);
  });

  test("LIVE4-03 Not now at the confirmation books nothing and stops the run", async () => {
    const { backend, last } = await play(fakeBackend(), {
      confirm: (live) => live.confirm(false),
    });
    expect(last).toMatchObject({ phase: "unconfirmed", step: 8 });
    expect(backend.count(operation)).toBe(0);
    expect(backend.count(`POST ${run}/stop`)).toBe(1);
  });

  test("LIVE4-04 Decline sends a real rejection and no presentation", async () => {
    const { backend, last } = await play(fakeBackend(), {
      waiting: (live) => live.decline(),
    });
    expect(backend.problems).toEqual([]);
    expect(last).toMatchObject({ phase: "declined", step: 5 });
    expect(backend.calls.find((call) => call.key === decision)?.body).toEqual({
      decision: "REJECTED",
      approved_claims: [],
    });
    expect(backend.count(presentation)).toBe(0);
    expect(backend.count(`POST ${run}/stop`)).toBe(1);
  });

  test("LIVE4-05 an expired consent ends the run with its code", async () => {
    const backend = fakeBackend();
    backend.next(decision, () => refuse(403, "CONSENT_EXPIRED"));
    const { last } = await play(backend);
    expect(last).toMatchObject({
      phase: "failed",
      error: "CONSENT_EXPIRED",
      outcomeUnknown: false,
    });
    expect(backend.count(presentation)).toBe(0);
    expect(backend.count(`POST ${run}/stop`)).toBe(1);
  });

  test("LIVE4-06 a taken time reloads the list and asks again", async () => {
    const backend = fakeBackend();
    backend.next("POST /svc/hospital/intents", () =>
      refuse(409, "SLOT_UNAVAILABLE"),
    );
    const notices: (string | null)[] = [];
    const { last } = await play(backend, {
      form: (live, seen) => {
        notices.push(seen.notice);
        live.sendForm(intent);
      },
    });
    expect(notices).toEqual([null, "SLOT_UNAVAILABLE"]);
    expect(backend.count("GET /svc/hospital/intents/slots")).toBe(2);
    expect(last.phase).toBe("done");
  });

  test("LIVE4-07 a refused credential never reaches the confirmation", async () => {
    const backend = fakeBackend();
    backend.next(presentation, () => Response.json({ result: "REJECTED" }));
    const { last, seen } = await play(backend);
    expect(last).toMatchObject({ phase: "failed", error: "REJECTED" });
    expect(seen.some((item) => item.phase === "confirm")).toBe(false);
    expect(backend.count(operation)).toBe(0);
  });

  test("LIVE4-08 a lost connection stops where it is and nothing advances", async () => {
    const backend = fakeBackend();
    backend.next(`GET ${run}`, () => Promise.reject(new TypeError("offline")));
    const { last, seen } = await play(backend);
    expect(last).toMatchObject({
      phase: "failed",
      error: "CONNECTION_LOST",
      step: 0,
    });
    expect(seen.some((item) => item.step > 0)).toBe(false);
  });

  test("LIVE4-09 REAUTH_REQUIRED asks again, survives a wrong password and carries on", async () => {
    const backend = fakeBackend();
    backend.next(operation, () => refuse(403, "REAUTH_REQUIRED"));
    const tries = ["wrong-one", "wrong-two", PASSWORD];
    const notices: (string | null)[] = [];
    const { last } = await play(backend, {
      reauth: (live, seen) => {
        notices.push(seen.notice);
        live.reauth(tries.shift()!);
      },
    });
    expect(notices).toEqual([
      "REAUTH_REQUIRED",
      "AUTHENTICATION_FAILED",
      "AUTHENTICATION_FAILED",
    ]);
    expect(backend.count(operation)).toBe(2);
    expect(last.phase).toBe("done");
  });

  test("LIVE4-10 a wrong password opens no wallet and asks again", async () => {
    const tries = ["wrong-one", "wrong-two", PASSWORD];
    let openedBeforeRightPassword = -1;
    let storesBeforeRightPassword = -1;
    const stores: WalletStore[] = [];
    const create = vi.spyOn(WalletStore.prototype, "createProfile");
    const answers: Answers = {
      locked: (live) => {
        if (tries.length === 1) {
          openedBeforeRightPassword = create.mock.calls.length;
          storesBeforeRightPassword = stores.length;
        }
        live.unlock(tries.shift()!);
      },
    };
    const { last, openStore } = await play(fakeBackend(), answers, stores);
    expect(storesBeforeRightPassword).toBe(0);
    expect(openStore).toHaveBeenCalledTimes(1);
    expect(openedBeforeRightPassword).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(last.phase).toBe("done");
  });

  test("LIVE4-11 the private form is sent before consent, even when both wait", async () => {
    const backend = fakeBackend();
    backend.agent.consentEarly = true;
    await play(backend);
    const keys = backend.keys();
    const form = keys.indexOf("POST /svc/hospital/intents");
    expect(form).toBeGreaterThan(-1);
    expect(keys.indexOf("GET /svc/wallet/v1/consents/pending")).toBeGreaterThan(
      form,
    );
    expect(keys.indexOf(decision)).toBeGreaterThan(form);
  });

  test("LIVE4-12 PRIV-01 no private value reaches the bridge, storage, console or page state", async () => {
    const written: unknown[] = [];
    const storage = {
      setItem: (...args: unknown[]) => written.push(args),
      getItem: () => null,
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
    for (const name of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, name).mockImplementation((...args) => {
        written.push(args);
      });
    const backend = fakeBackend();
    backend.next(operation, () => refuse(500, "INTERNAL_ERROR"));
    const { seen, last } = await play(backend);

    expect(last).toMatchObject({ phase: "failed", error: "INTERNAL_ERROR" });
    expect(written).toEqual([]);
    const bridge = JSON.stringify(
      backend.calls.filter((call) => call.url.includes("/svc/agent/")),
    );
    const state = JSON.stringify(seen);
    for (const value of [PASSWORD, ...Object.values(secrets)]) {
      expect(bridge).not.toContain(value);
      expect(state).not.toContain(value);
    }
    for (const value of [intent.department, intent.reason, SLOT])
      expect(bridge).not.toContain(value);
    expect(state).not.toContain(intent.reason);
    expect(state).not.toContain("raw text");
  });

  test("LIVE4-13 leaving stops the agent, signs out and locks the wallet", async () => {
    let left: Promise<void> | undefined;
    const { backend, stores } = await play(fakeBackend(), {
      permission: (live) => {
        left = live.dispose();
      },
    });
    await left;
    expect(backend.problems).toEqual([]);
    expect(backend.count(`POST ${run}/stop`)).toBe(1);
    for (const key of logout) expect(backend.count(key)).toBe(1);
    await expect(stores[0]!.listCredentials("meera")).rejects.toThrow(
      "Wallet locked",
    );
  });

  test("LIVE4-14 a request for a third detail is never approved", async () => {
    const backend = fakeBackend();
    backend.claims.push("identity_number");
    const { last } = await play(backend);
    expect(last).toMatchObject({
      phase: "failed",
      error: "CLAIM_NOT_ALLOWED",
    });
    expect(backend.count(decision)).toBe(0);
    expect(backend.count(presentation)).toBe(0);
  });

  test("LIVE4-15 the probes show what the gateway answered, even a success", async () => {
    const { live, backend } = await play();
    await live.probe("extra_claim");
    backend.next(`POST ${run}/probes`, () =>
      Response.json({ status: 200, code: null }),
    );
    await live.probe("second_booking");
    expect(backend.problems).toEqual([]);
    expect(live.snapshot().probes).toEqual({
      extra_claim: { status: 422, code: "VALIDATION_ERROR" },
      second_booking: { status: 200, code: null },
    });
  });

  test("LIVE4-16 an agent that ends without success is not reported as booked", async () => {
    const backend = fakeBackend();
    backend.next(`GET ${run}`, () =>
      Response.json({
        events: [{ type: "end", result: "FAILED_GATEWAY" }],
        next: 1,
        status: "ended",
      }),
    );
    const { last } = await play(backend);
    expect(last).toMatchObject({ phase: "failed", error: "FAILED_GATEWAY" });
  });

  test("LIVE4-19 an agent that fails after her approval is not reported as booked", async () => {
    const backend = fakeBackend();
    backend.agent.result = "FAILED";
    const { last, seen } = await play(backend);
    expect(backend.problems).toEqual([]);
    expect(backend.count(operation)).toBe(1);
    expect(last).toMatchObject({
      phase: "failed",
      error: "FAILED",
      outcomeUnknown: false,
    });
    expect(seen.some((item) => item.phase === "done")).toBe(false);
  });

  test.each([
    ["another workflow", { workflow_id: ids.run }, "REQUEST_MISMATCH"],
    ["another service", { service_id: "demo-bank" }, "REQUEST_MISMATCH"],
    ["another operation", { operation: "cancel" }, "REQUEST_MISMATCH"],
    ["another purpose", { purpose: "marketing" }, "REQUEST_MISMATCH"],
    ["two uses", { max_executions: 2 }, "REQUEST_MISMATCH"],
    ["an active status", { status: "ACTIVE" }, "REQUEST_MISMATCH"],
    ["a past expiry", { expires_at: "2020-01-01T00:00:00Z" }, "EXPIRED"],
  ])(
    "LIVE4-20 a grant with %s is never approved",
    async (_name, change, code) => {
      const backend = fakeBackend();
      Object.assign(backend.grant, change);
      const { last, seen } = await play(backend);
      expect(last).toMatchObject({ phase: "failed", error: code });
      expect(seen.some((item) => item.phase === "permission")).toBe(false);
      expect(backend.count(delegation)).toBe(0);
    },
  );

  test("LIVE4-21 the permission shows what the grant says is left", async () => {
    const backend = fakeBackend();
    backend.grant.expires_at = new Date(Date.now() + 7 * 60000).toISOString();
    const { last } = await play(backend);
    expect(last.permission).toEqual({ uses: 1, minutes: 7 });
  });

  test.each(["service_id", "purpose", "audience"])(
    "LIVE4-22 a consent with another %s is never allowed",
    async (field) => {
      const backend = fakeBackend();
      backend.consent[field] = "someone-else";
      const { last, seen } = await play(backend);
      expect(last).toMatchObject({
        phase: "failed",
        error: "REQUEST_MISMATCH",
      });
      expect(seen.some((item) => item.phase === "waiting")).toBe(false);
      expect(backend.count(decision)).toBe(0);
    },
  );

  test("LIVE4-23 a booking for another service is never approved", async () => {
    const backend = fakeBackend();
    backend.booking.service_id = "demo-bank";
    const { last, seen } = await play(backend);
    expect(last).toMatchObject({ phase: "failed", error: "REQUEST_MISMATCH" });
    expect(seen.some((item) => item.phase === "confirm")).toBe(false);
    expect(backend.count(operation)).toBe(0);
  });

  test("LIVE4-24 a refused approval answer leaves the outcome unknown", async () => {
    const backend = fakeBackend();
    backend.next(operation, () => refuse(409, "EXECUTION_UNKNOWN"));
    const { last } = await play(backend);
    expect(last).toMatchObject({
      phase: "failed",
      error: "EXECUTION_UNKNOWN",
      outcomeUnknown: true,
    });
  });

  test("LIVE4-25 a connection lost after approval leaves the outcome unknown", async () => {
    const backend = fakeBackend();
    const { last } = await play(backend, {
      confirm: (live) => {
        backend.next(`GET ${run}`, () =>
          Promise.reject(new TypeError("offline")),
        );
        live.confirm(true);
      },
    });
    expect(last).toMatchObject({
      phase: "failed",
      error: "CONNECTION_LOST",
      outcomeUnknown: true,
    });
  });

  test.each(["FAILED_GATEWAY", "EXECUTION_UNKNOWN", "FAILED_RUNTIME"])(
    "LIVE4-26 an agent ending %s after approval leaves the outcome unknown",
    async (result) => {
      const backend = fakeBackend();
      backend.agent.result = result;
      const { last } = await play(backend);
      expect(last).toMatchObject({
        phase: "failed",
        error: result,
        outcomeUnknown: true,
      });
    },
  );

  test("LIVE4-27 an answer for one phase cannot satisfy another", async () => {
    const taken: boolean[] = [];
    const tried = new Set<string>();
    // Once per phase, so a missing guard fails the test instead of looping.
    const early = (live: LiveSession, phase: string) => {
      if (tried.has(phase)) return;
      tried.add(phase);
      live.confirm(true);
      live.permit(true);
      taken.push(live.snapshot().busy);
    };
    const { last, backend } = await play(fakeBackend(), {
      locked: (live) => {
        early(live, "locked");
        live.unlock(PASSWORD);
      },
      waiting: (live) => {
        early(live, "waiting");
        live.allow(PASSWORD);
      },
    });
    expect(taken).toEqual([false, false]);
    expect(backend.problems).toEqual([]);
    expect(last.phase).toBe("done");
  });

  test.each([
    ["a transport failure", offline],
    ["a 502", () => refuse(502, "UPSTREAM_ERROR")],
    ["an empty 500", () => new Response(null, { status: 500 })],
    ["an unreadable answer", () => new Response("<html>")],
  ])(
    "ISSUE-011 CONS-01 an approval lost to %s is asked for again once",
    async (_name, answer) => {
      const backend = fakeBackend();
      backend.next(decision, answer);
      const { last } = await play(backend);
      expect(backend.problems).toEqual([]);
      expect(last).toMatchObject({ phase: "done", error: null });
      expect(backend.count(decision)).toBe(1);
      expect(backend.count(reissue)).toBe(1);
      expect(backend.count(presentation)).toBe(1);
    },
  );

  test.each([
    [409, "CONFLICT"],
    [403, "CONSENT_EXPIRED"],
    [401, "SESSION_INVALID"],
  ])(
    "ISSUE-011 AUTH a %i %s refusal asks for no new challenge",
    async (status, code) => {
      const backend = fakeBackend();
      backend.next(decision, () => refuse(status, code));
      const { last } = await play(backend);
      expect(last).toMatchObject({ phase: "failed", error: code });
      expect(backend.count(reissue)).toBe(0);
    },
  );

  test("ISSUE-011 AUTH a wrong password asks for no new challenge", async () => {
    const backend = fakeBackend();
    backend.next(decision, () => refuse(401, "AUTHENTICATION_FAILED"));
    const { last } = await play(backend);
    expect(last.phase).toBe("done");
    expect(backend.count(reissue)).toBe(0);
    expect(backend.count(decision)).toBe(2);
  });

  test("ISSUE-011 CONS-02 a lost rejection asks for no challenge", async () => {
    const backend = fakeBackend();
    backend.next(decision, offline);
    const { last } = await play(backend, {
      waiting: (live) => live.decline(),
    });
    expect(last).toMatchObject({ phase: "failed", error: "CONNECTION_LOST" });
    expect(backend.count(reissue)).toBe(0);
  });

  test("ISSUE-011 CONS-01 a failed reissue shows the first error", async () => {
    const backend = fakeBackend();
    backend.next(decision, () => refuse(502, "UPSTREAM_ERROR"));
    backend.next(reissue, () => refuse(409, "CONFLICT"));
    const { last } = await play(backend);
    expect(last).toMatchObject({ phase: "failed", error: "UPSTREAM_ERROR" });
    expect(backend.count(reissue)).toBe(1);
    expect(backend.count(presentation)).toBe(0);
  });
});
