// The services are a typed fake of docs/app-contract.md; the wallet store, the
// credential and the presentation are the real ones.
import { ES256, generateSalt, hasher } from "@owf/crypto";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import { WalletStore } from "@svagrant/wallet-core";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createBooking } from "@/booking/app";
import { invitationToken, watchInvitation } from "@/route";

import { createSession } from "./session";
import {
  dropLeftovers,
  EXPIRED_STORES,
  walletClient,
  type Consent,
} from "./wallet";

const ORIGIN = "http://page.test";
const GATEWAY = "/svc/gateway/api/v1/citizen";
const pad = (name: string) => name.padEnd(43, "x");
const WORKFLOW = "22222222-2222-4222-8222-222222222222";
const REQUEST = "44444444-4444-4444-8444-444444444444";
const CHALLENGE = "55555555-5555-4555-8555-555555555555";
const who = {
  meera: {
    profile: "meera-0123456789abcdef01234567",
    password: "PRACTICE-maple-river-42",
    name: "SECRET_Meera Raman",
  },
  tara: {
    profile: "tara-0123456789abcdef01234567",
    password: "PRACTICE-cedar-lake-77",
    name: "SECRET_Tara Raman",
  },
};
type Persona = keyof typeof who;

async function credential(proof: string, name: string) {
  const header = JSON.parse(
    Buffer.from(proof.split(".")[0], "base64url").toString(),
  ) as { jwk: JsonWebKey };
  const { privateKey } = await ES256.generateKeyPair();
  const issuer = new SdJwtVcInstance({
    hasher,
    saltGenerator: generateSalt,
    signer: await ES256.getSigner(privateKey),
    signAlg: "ES256",
  });
  return issuer.issue(
    {
      iss: "https://issuer.synthetic.test",
      vct: "demo.identity.v1",
      iat: Math.floor(Date.now() / 1000),
      cnf: { jwk: header.jwk },
      full_name: name,
      date_of_birth: "1964-05-12",
      identity_number: "SECRET_identity_number",
    },
    { _sd: ["full_name", "date_of_birth", "identity_number"] },
  );
}

function backend() {
  const calls: { key: string; body: unknown; auth: string }[] = [];
  const override = new Map<string, () => Response | Promise<Response>>();
  let signedIn: Persona = "meera";
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const none = () => new Response(null, { status: 204 });

  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    let body: unknown = init.body;
    try {
      body = JSON.parse(String(init.body as string));
    } catch {
      /* a form body */
    }
    const key = `${init.method ?? "GET"} ${url.pathname}`;
    calls.push({ key, body, auth: headers.get("authorization") ?? "" });
    const replaced = override.get(key);
    if (replaced) return replaced();
    switch (key) {
      case "POST /svc/wallet/v1/guests":
        return json(
          {
            expires_at: "2099-01-01T00:00:00Z",
            people: Object.entries(who).map(([persona, value]) => ({
              persona,
              profile_id: value.profile,
              password: value.password,
            })),
          },
          201,
        );
      case "POST /svc/wallet/v1/sessions": {
        const sent = body as { profileId: string; password: string };
        const found = Object.entries(who).find(
          ([, v]) =>
            v.profile === sent.profileId && v.password === sent.password,
        );
        if (!found) return json({ error: "AUTHENTICATION_FAILED" }, 401);
        signedIn = found[0] as Persona;
        return json({ token: pad(`SECRET_wallet_${signedIn}`) }, 201);
      }
      case "POST /svc/wallet/v1/sessions/reauth":
      case "DELETE /svc/wallet/v1/sessions/current":
      case "DELETE /svc/gateway/api/v1/citizen-sessions/current":
        return none();
      case "POST /svc/wallet/v1/gateway-assertions":
        return json({ assertion: "SECRET_assertion" });
      case "POST /svc/gateway/api/v1/citizen-sessions":
        return json({ csrf_token: pad("SECRET_csrf") }, 201);
      case "GET /svc/issuer/.well-known/jwks.json":
        return json({ keys: [{ kid: "test-kid" }] });
      case "POST /svc/wallet/v1/credential-offers":
        return json({ pre_authorized_code: pad("SECRET_offer") }, 201);
      case "POST /token":
        return json({
          access_token: pad("SECRET_access"),
          token_type: "Bearer",
          expires_in: 300,
          c_nonce: pad("SECRET_cnonce"),
          c_nonce_expires_in: 300,
        });
      case "POST /credentials": {
        const sent = body as { proof: { jwt: string } };
        return json({
          credential: await credential(sent.proof.jwt, who[signedIn].name),
          format: "dc+sd-jwt",
        });
      }
      case `POST /svc/wallet/v1/consents/${REQUEST}/decision`:
        return json({
          request_id: REQUEST,
          status: "APPROVED",
          challenge_ref: CHALLENGE,
          nonce: "SECRET_nonce",
          audience: "demo-hospital",
          expires_at: "2099-01-01T00:00:00Z",
        });
      case "POST /svc/hospital/verifications/presentations":
        return json({ result: "VERIFIED" });
      case "POST /svc/gateway/api/v1/citizen/invitations/accept":
        return json({ workflow_id: WORKFLOW, operation_ref: WORKFLOW });
      default:
        return json({ error: { code: "NOT_FOUND" } }, 404);
    }
  }) as unknown as typeof globalThis.fetch;

  return { fetch, calls, override };
}

function page(server = backend(), kept = new Map<string, string>()) {
  const stores: WalletStore[] = [];
  const indexedDB = new IDBFactory();
  const session = createSession({
    fetch: server.fetch,
    origin: ORIGIN,
    storage: {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    },
    openStore: (databaseName) => {
      const store = new WalletStore({ databaseName, indexedDB });
      stores.push(store);
      return store;
    },
  });
  return { server, kept, stores, session, wallet: walletClient(session) };
}

async function signedIn() {
  const tab = page();
  await tab.session.startPractice();
  await tab.session.signIn("meera", who.meera.password);
  return tab;
}

const consent = (change: Partial<Consent> = {}): Consent => ({
  request_id: REQUEST,
  workflow_id: WORKFLOW,
  service_id: "demo-hospital",
  purpose: "patient_registration",
  requested_claims: ["full_name", "date_of_birth"],
  verifier_challenge_ref: CHALLENGE,
  audience: "demo-hospital",
  status: "PENDING",
  expires_at: "2099-01-01T00:00:00Z",
  ...change,
});

afterEach(() => vi.restoreAllMocks());

describe("an expired digital ID left in the browser", () => {
  const make = async (factory: IDBFactory, name: string) => {
    const store = new WalletStore({ databaseName: name, indexedDB: factory });
    await store.createProfile("p", "password");
    await store.unlock("p", "password");
    return store;
  };
  const names = async (factory: IDBFactory) =>
    (await factory.databases()).map((item) => item.name).sort();

  test("is dropped at the next start, and no other database", async () => {
    const factory = new IDBFactory();
    const others = ["not-svagrant-expired-1", "svagrant-wallet-v1"];
    for (const name of [...others, `${EXPIRED_STORES}1`])
      await (await make(factory, name)).close();
    await dropLeftovers(factory);
    await vi.waitFor(async () => expect(await names(factory)).toEqual(others));
  });

  test("another tab that still uses it is not disturbed", async () => {
    const factory = new IDBFactory();
    const theirs = await make(factory, `${EXPIRED_STORES}2`);
    await dropLeftovers(factory);
    expect(await theirs.isSharingLocked("p")).toBe(false);
    await theirs.storeCredential("p", "a~b~");
    expect(await theirs.listCredentials("p")).toEqual(["a~b~"]);
    await theirs.close();
    await vi.waitFor(async () => expect(await names(factory)).toEqual([]));
  });

  test("never stops the page", async () => {
    const broken = [
      undefined,
      {},
      { databases: () => Promise.reject(new Error("no")) },
    ];
    for (const factory of broken)
      await expect(
        dropLeftovers(factory as unknown as IDBFactory),
      ).resolves.toBeUndefined();
  });
});

test("the limit on digital ID offers arrives as RATE_LIMITED", async () => {
  const tab = await signedIn();
  tab.server.override.set("POST /svc/wallet/v1/credential-offers", () =>
    Response.json({ error: "RATE_LIMITED" }, { status: 429 }),
  );
  await expect(tab.wallet.expired(async () => {})).rejects.toThrow(
    "RATE_LIMITED",
  );
});

describe("session", () => {
  test("PRIV: storage and the log never get a token, nonce, claim or link", async () => {
    const log = (["log", "info", "warn", "error", "debug"] as const).map(
      (name) => vi.spyOn(console, name),
    );
    const tab = await signedIn();
    await tab.wallet.share(consent(), "demo-hospital");
    const listeners: (() => void)[] = [];
    const address = {
      hash: "#/join/SECRET_link",
      pathname: "/",
      search: "",
    };
    watchInvitation({
      location: address,
      history: {
        replaceState: (_, __, url) => {
          address.hash = url.slice(url.indexOf("#"));
        },
      },
      addEventListener: (_, listener) => listeners.push(listener),
    });
    expect(address.hash).toBe("#/join");
    await createBooking(tab.session).gateway.accept(invitationToken()!);
    expect(tab.server.calls.at(-1)!.body).toEqual({ token: "SECRET_link" });

    const stored = JSON.stringify([...tab.kept]);
    expect(stored).toContain(who.meera.password);
    expect(stored).not.toContain("SECRET_");
    for (const spy of log) expect(spy).not.toHaveBeenCalled();
  });

  test("PRIV: after switching to Tara nothing of Meera can be read", async () => {
    const tab = await signedIn();
    expect((await tab.wallet.claims()).full_name).toBe(who.meera.name);
    const meeras = tab.stores[0];

    // An answer asked for as Meera arrives after the switch.
    let release!: () => void;
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    tab.server.override.set("GET /svc/wallet/v1/consents/pending", () => {
      asked();
      return new Promise<Response>((resolve) => {
        release = () => resolve(Response.json({ items: [consent()] }));
      });
    });
    const late = tab.wallet.pending();
    const refused = expect(late).rejects.toThrow("SWITCHED");
    await reached;
    await tab.session.signIn("tara", who.tara.password);
    release();
    await refused;

    expect((await tab.wallet.claims()).full_name).toBe(who.tara.name);
    await expect(meeras.listCredentials(who.meera.profile)).rejects.toThrow();
  });

  test("a reload signs a practice copy in again, and nothing else", async () => {
    const first = await signedIn();
    const reload = page(first.server, first.kept);
    await reload.session.ready();
    expect(reload.session.who()).toBe("meera");

    const stranger = page(first.server, new Map([["svagrant-who", "meera"]]));
    await expect(stranger.session.ready()).rejects.toThrow("SIGNED_OUT");
  });

  test("GUEST_ENDED ends the copy", async () => {
    const tab = await signedIn();
    tab.server.override.set("GET /svc/wallet/v1/consents/pending", () =>
      Response.json({ error: "GUEST_ENDED" }, { status: 401 }),
    );
    await expect(tab.wallet.pending()).rejects.toThrow();
    expect(tab.session.expired()).toBe(true);
    await expect(tab.session.ready()).rejects.toThrow("GUEST_ENDED");
  });
});

describe("the agent's run", () => {
  const approved = (server: ReturnType<typeof backend>) => {
    const answer = (key: string, body: object, status = 200) =>
      server.override.set(key, () => Response.json(body, { status }));
    answer(`GET ${GATEWAY}/workflows/${WORKFLOW}`, {
      workflow_id: WORKFLOW,
      subject_ref: WORKFLOW,
      operations: [
        { operation: "book_appointment", state: "READY_FOR_EXECUTION" },
      ],
    });
    answer(`GET ${GATEWAY}/delegations`, { items: [] });
    answer(`POST ${GATEWAY}/run-tickets`, { ticket: "SECRET_ticket" }, 201);
    answer(
      "POST /svc/runner/runs",
      { run_id: "r1", run_token: "SECRET_run" },
      201,
    );
  };

  test("AGENT: a visit left without a run gets one for itself, once", async () => {
    const tab = await signedIn();
    approved(tab.server);
    const app = createBooking(tab.session);
    const sent = (key: string) =>
      tab.server.calls.filter((call) => call.key === key);

    await app.visit(WORKFLOW);
    await vi.waitFor(() =>
      expect(sent("POST /svc/runner/runs")).toHaveLength(1),
    );
    await app.visit(WORKFLOW);
    // The run is asked for behind the screen: give a second one time to start.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sent(`POST ${GATEWAY}/run-tickets`)).toHaveLength(1);
    expect(sent(`POST ${GATEWAY}/run-tickets`)[0].body).toEqual({
      purpose: "book_appointment",
      workflow_id: WORKFLOW,
    });
  });

  test("a 429 is waited out, and a hidden page asks the run nothing", async () => {
    const tab = await signedIn();
    approved(tab.server);
    let asked = 0;
    tab.server.override.set("GET /svc/runner/runs/r1", () =>
      asked++ === 0
        ? Response.json(
            { error: { code: "RATE_LIMITED" } },
            { status: 429, headers: { "Retry-After": "7" } },
          )
        : Response.json({
            events: [{ type: "step", workflow_id: WORKFLOW }],
            next: 1,
            status: "running",
          }),
    );
    let show!: () => void;
    let hidden: Promise<void> | null = new Promise((r) => (show = r));
    const sleep = vi.fn(async () => {});
    const app = createBooking(tab.session, sleep, () =>
      Promise.resolve(hidden),
    );

    const booked = app.book();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tab.server.calls.some((c) => c.key.includes("/svc/runner"))).toBe(
      false,
    );
    hidden = null;
    show();
    await expect(booked).resolves.toBe(WORKFLOW);
    expect(sleep).toHaveBeenCalledWith(7000);
  });
});

describe("a request that is not the one on screen", () => {
  test.each([
    ["another purpose", { purpose: "marketing" }, "REQUEST_MISMATCH"],
    ["another audience", { audience: "demo-attendant" }, "REQUEST_MISMATCH"],
    [
      "one more detail",
      { requested_claims: ["full_name", "date_of_birth", "identity_number"] },
      "CLAIM_NOT_ALLOWED",
    ],
  ])("PRIV: %s is refused and nothing is sent", async (_, change, code) => {
    const tab = await signedIn();
    const before = tab.server.calls.length;
    await expect(
      tab.wallet.share(consent(change), "demo-hospital"),
    ).rejects.toThrow(code);
    expect(tab.server.calls.length).toBe(before);
  });

  test("CONS: a permission that differs from the page is not approved", async () => {
    const tab = await signedIn();
    tab.server.override.set(
      `GET /svc/gateway/api/v1/citizen/delegations/${REQUEST}`,
      () =>
        Response.json({
          status: "PROPOSED",
          workflow_id: WORKFLOW,
          service_id: "demo-hospital",
          operation: "book_appointment",
          purpose: "patient_registration",
          max_executions: 5,
        }),
    );
    await expect(
      createBooking(tab.session).allow(REQUEST, WORKFLOW, "book_appointment"),
    ).rejects.toThrow("REQUEST_MISMATCH");
    expect(tab.server.calls.some((call) => call.key.endsWith("/approve"))).toBe(
      false,
    );
  });
});

describe("fewer reads, and a lost presentation", () => {
  const PRESENT = "POST /svc/hospital/verifications/presentations";
  const DECIDE = `POST /svc/wallet/v1/consents/${REQUEST}/decision`;
  const CHALLENGE_AGAIN = `POST /svc/wallet/v1/consents/${REQUEST}/challenge`;

  test("ten visits: the permissions are read once a round", async () => {
    const tab = await signedIn();
    const answer = (key: string, body: object) =>
      tab.server.override.set(key, () => Response.json(body));
    const ids = Array.from({ length: 10 }, (_, i) => `w${i}`);
    answer(`GET ${GATEWAY}/workflows`, {
      items: ids.map((workflow_id) => ({
        workflow_id,
        subject_ref: WORKFLOW,
        state: "COMPLETED",
        operations: [{ operation: "book_appointment", state: "COMPLETED" }],
      })),
    });
    answer(`GET ${GATEWAY}/delegations`, { items: [] });
    const before = tab.server.calls.length;
    await createBooking(tab.session).home();
    const gateway = tab.server.calls
      .slice(before)
      .filter((call) => call.key.includes("/svc/gateway/"));
    expect(gateway.map((call) => call.key)).toEqual([
      `GET ${GATEWAY}/workflows`,
      `GET ${GATEWAY}/delegations`,
    ]);
  });

  test("sharing again after a lost presentation asks for the challenge once", async () => {
    const tab = await signedIn();
    tab.server.override.set(PRESENT, () => {
      throw new TypeError("network");
    });
    await expect(tab.wallet.share(consent(), "demo-hospital")).rejects.toThrow(
      "CONNECTION_LOST",
    );
    tab.server.override.delete(PRESENT);
    tab.server.override.set(DECIDE, () =>
      Response.json({ error: "CONFLICT" }, { status: 409 }),
    );
    tab.server.override.set(CHALLENGE_AGAIN, () =>
      Response.json({
        challenge_ref: CHALLENGE,
        nonce: "SECRET_nonce2",
        audience: "demo-hospital",
      }),
    );
    const before = tab.server.calls.length;
    await tab.wallet.share(consent(), "demo-hospital");
    const keys = tab.server.calls.slice(before).map((call) => call.key);
    expect(keys.filter((key) => key === DECIDE)).toHaveLength(1);
    expect(keys.filter((key) => key === CHALLENGE_AGAIN)).toHaveLength(1);
    expect(keys.filter((key) => key === PRESENT)).toHaveLength(1);
  });

  // A gateway that lists a request until its details have arrived.
  async function lost() {
    const tab = await signedIn();
    const server = { status: "PENDING" };
    tab.server.override.set("GET /svc/wallet/v1/consents/pending", () =>
      Response.json({
        items:
          server.status === "ARRIVED"
            ? []
            : [consent({ status: server.status })],
      }),
    );
    tab.server.override.set(DECIDE, () => {
      if (server.status !== "PENDING")
        return Response.json({ error: "CONFLICT" }, { status: 409 });
      server.status = "APPROVED";
      return Response.json({
        challenge_ref: CHALLENGE,
        nonce: "SECRET_nonce",
        audience: "demo-hospital",
      });
    });
    tab.server.override.set(CHALLENGE_AGAIN, () =>
      Response.json({
        challenge_ref: CHALLENGE,
        nonce: "SECRET_nonce2",
        audience: "demo-hospital",
      }),
    );
    tab.server.override.set(PRESENT, () => {
      throw new TypeError("network");
    });
    await expect(tab.wallet.share(consent(), "demo-hospital")).rejects.toThrow(
      "CONNECTION_LOST",
    );
    // The browser is closed and opened again: nothing is left in the page.
    const again = page(tab.server, tab.kept);
    await again.session.signIn("meera", who.meera.password);
    tab.server.override.set(PRESENT, () => {
      server.status = "ARRIVED";
      return Response.json({ result: "VERIFIED" });
    });
    return { tab: again, server };
  }

  test("after a reload the approved details are shared, once", async () => {
    const { tab } = await lost();
    const [listed] = await tab.wallet.pending();
    expect(listed).toEqual(consent({ status: "APPROVED" }));
    const before = tab.server.calls.length;
    await tab.wallet.share(listed, "demo-hospital");
    const keys = tab.server.calls.slice(before).map((call) => call.key);
    expect(keys.filter((key) => key === PRESENT)).toHaveLength(1);
    // Nothing offers it a second time.
    expect(await tab.wallet.pending()).toEqual([]);
  });

  test("no after a reload is taken while nothing has arrived", async () => {
    const { tab } = await lost();
    const before = tab.server.calls.length;
    await expect(tab.wallet.refuse(REQUEST)).resolves.toBe(true);
    expect(
      tab.server.calls.slice(before).some((call) => call.key === PRESENT),
    ).toBe(false);
  });

  test("no is never taken for details that have arrived", async () => {
    const { tab, server } = await lost();
    server.status = "ARRIVED";
    await expect(tab.wallet.refuse(REQUEST)).rejects.toThrow("CONFLICT");
  });

  test("a lost network while sharing is turned on is not a wrong password", async () => {
    const tab = await signedIn();
    await tab.wallet.stopSharing();
    tab.server.override.set("POST /svc/wallet/v1/sessions/reauth", () => {
      throw new TypeError("network");
    });
    await expect(tab.wallet.startSharing("wrong-one-99")).rejects.toThrow(
      "CONNECTION_LOST",
    );
  });
});

describe("sharing stopped, and a send that failed", () => {
  const PRESENT = "POST /svc/hospital/verifications/presentations";

  test.each([
    ["demo-hospital", consent()],
    [
      "demo-attendant",
      consent({
        service_id: "demo-attendant",
        audience: "demo-attendant",
        purpose: "attendant_registration",
        requested_claims: ["full_name", "age_over_18"],
      }),
    ],
  ] as const)("PRIV: nothing leaves for %s", async (service, request) => {
    const tab = await signedIn();
    await tab.wallet.stopSharing();
    const before = tab.server.calls.length;
    await expect(tab.wallet.share(request, service)).rejects.toThrow(
      "SHARING_LOCKED",
    );
    expect(tab.server.calls.length).toBe(before);
  });

  test.each([
    ["RECEIPT_DELIVERY_FAILED", 502],
    ["SERVICE_BUSY", 503],
  ])("after the details left, %s claims nothing", async (code, status) => {
    const tab = await signedIn();
    tab.server.override.set(PRESENT, () =>
      Response.json({ error: { code } }, { status }),
    );
    await expect(tab.wallet.share(consent(), "demo-hospital")).rejects.toThrow(
      "PRESENTATION_FAILED",
    );
  });

  test("other tabs hear of a sign-in before the cookie changes", async () => {
    const tab = await signedIn();
    // A second tab: the same storage, nobody signed in yet.
    const second = page(tab.server, tab.kept);
    let atCookie: string | undefined;
    tab.server.override.set("POST /svc/gateway/api/v1/citizen-sessions", () => {
      atCookie = tab.kept.get("svagrant-who");
      return Response.json({ csrf_token: pad("SECRET_csrf") }, { status: 201 });
    });
    await second.session.signIn("tara", who.tara.password);
    expect(atCookie).toBe("tara");
  });

  test("a sign-in that fails leaves nobody named", async () => {
    const tab = await signedIn();
    const second = page(tab.server, tab.kept);
    tab.server.override.set("POST /svc/gateway/api/v1/citizen-sessions", () =>
      Response.json({ error: "INTERNAL_ERROR" }, { status: 500 }),
    );
    await expect(
      second.session.signIn("tara", who.tara.password),
    ).rejects.toThrow();
    expect(tab.kept.has("svagrant-who")).toBe(false);
  });
});
