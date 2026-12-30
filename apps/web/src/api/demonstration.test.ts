// What the two situations at the hospital do in this browser: the copy sent
// twice, and the ID that has run out, which lives in a database of its own.
import { beforeEach, describe, expect, test, vi } from "vitest";

import { LiveError } from "@/live/http";

import type { Session } from "./session";
import { type Consent, walletClient } from "./wallet";

const core = vi.hoisted(() => ({
  built: [] as unknown[],
  stored: [] as unknown[],
  reply: "VERIFIED",
}));

vi.mock("@svagrant/wallet-core", () => ({
  requestCredential: async (store: unknown) => {
    core.stored.push(store);
  },
  buildPresentation: async (store: { name: string }) => {
    core.built.push(store);
    return `presentation-from-${store.name}`;
  },
  sendPresentation: async () => ({ status: 200, result: core.reply }),
}));

let opened: string[];
let dropped: string[];
let asked: { path: string; body: unknown }[];
let second: Error | object;

beforeEach(() => {
  core.built = [];
  core.stored = [];
  core.reply = "VERIFIED";
  opened = [];
  dropped = [];
  asked = [];
  second = new LiveError("NONCE_REPLAY");
});

const store = (name: string) => ({
  name,
  isSharingLocked: async () => false,
  createProfile: async () => {},
  unlock: async () => {},
  lock: () => {},
  close: async () => {},
});

const own = store("the-persons-own");

const session = () =>
  ({
    epoch: () => 0,
    now: () => 0,
    origin: "http://page.test",
    asPerson: (work: (current: object) => unknown) =>
      work({ store: own, profileId: "meera-1" }),
    openStore: (name: string) => (opened.push(name), store(name)),
    deleteStore: (name: string) => dropped.push(name),
    wallet: async (path: string, options: { body?: object }) => {
      asked.push({ path, body: options.body });
      return path === "/v1/credential-offers"
        ? { pre_authorized_code: "p" }
        : { challenge_ref: "ref", audience: "demo-hospital", nonce: "n" };
    },
    http: {
      guarded: fetch,
      viaWallet: (_code: string, work: () => unknown) => work(),
      send: async (_service: string, path: string, options: object) => {
        asked.push({ path, body: (options as { body: object }).body });
        if (second instanceof Error) throw second;
        return second;
      },
    },
  }) as unknown as Session;

const consent: Consent = {
  request_id: "c",
  workflow_id: "w",
  service_id: "demo-hospital",
  purpose: "patient_registration",
  requested_claims: ["full_name", "date_of_birth"],
  verifier_challenge_ref: "ref",
  audience: "demo-hospital",
  status: "PENDING",
  expires_at: "2099-01-01T00:00:00Z",
};

const copies = () =>
  asked.filter((call) => call.path === "/verifications/presentations");

describe("sent twice", () => {
  test("the very same bytes go a second time, once", async () => {
    const answer = await walletClient(session()).share(
      consent,
      "demo-hospital",
      { twice: true },
    );
    expect(answer).toBe("NONCE_REPLAY");
    expect(core.built).toHaveLength(1);
    expect(copies().map((call) => call.body)).toEqual([
      {
        challenge_ref: "ref",
        presentation: "presentation-from-the-persons-own",
      },
    ]);
  });

  test("an ordinary sharing sends it once and keeps no copy", async () => {
    const answer = await walletClient(session()).share(
      consent,
      "demo-hospital",
    );
    expect(answer).toBeUndefined();
    expect(copies()).toHaveLength(0);
  });

  test("a copy that could not be sent is not an answer", async () => {
    second = new LiveError("CONNECTION_LOST");
    await expect(
      walletClient(session()).share(consent, "demo-hospital", { twice: true }),
    ).rejects.toThrow("CONNECTION_LOST");
  });
});

describe("the digital ID that has run out", () => {
  const send = () => {
    const wallet = walletClient(session());
    return wallet.expired((from) =>
      wallet.share(consent, "demo-hospital", { from }),
    );
  };

  test("is asked for as such, kept apart, sent from there, then dropped", async () => {
    await send();
    expect(asked[0]).toEqual({
      path: "/v1/credential-offers",
      body: { expired: true },
    });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^svagrant-expired-/);
    expect(core.stored.map((item) => (item as { name: string }).name)).toEqual(
      opened,
    );
    expect(core.built.map((item) => (item as { name: string }).name)).toEqual(
      opened,
    );
    expect(dropped).toEqual(opened);
  });

  test("is dropped also when the hospital refuses it", async () => {
    core.reply = "REJECTED";
    await expect(send()).rejects.toThrow("REJECTED");
    expect(dropped).toEqual(opened);
  });
});
