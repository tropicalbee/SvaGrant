import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  WalletStore,
  buildPresentation,
  requestCredential,
} from "../src/index.js";

let factory: IDBFactory;
let databaseName: string;
let store: WalletStore;
const slow = 120_000;
const passwordFor = (id: string) => `TEST_PRIV_HOUSEHOLD_PASSWORD_${id}`;

beforeEach(() => {
  factory = new IDBFactory();
  databaseName = crypto.randomUUID();
  store = new WalletStore({ indexedDB: factory, databaseName });
});
afterEach(async () => {
  await store.close();
});

async function create(...ids: string[]) {
  for (const id of ids) await store.createProfile(id, passwordFor(id));
}
async function storedProfileIds(): Promise<string[]> {
  const open = factory.open(databaseName, 1);
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(new Error("open failed"));
  });
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const request = database
        .transaction("profiles", "readonly")
        .objectStore("profiles")
        .getAllKeys();
      request.onsuccess = () => resolve(request.result as string[]);
      request.onerror = () => reject(new Error("read failed"));
    });
  } finally {
    database.close();
  }
}
// Attaches the handler at once, so a rejection while the test awaits something
// else is not reported as unhandled.
function settle(promise: Promise<unknown>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (caught: unknown) => caught as Error,
  );
}
async function expectWalletLocked(profileId: string) {
  await expect(store.isSharingLocked(profileId)).rejects.toThrow(
    "Wallet locked",
  );
}

describe("U4 household", () => {
  test(
    "U4 household: a wallet holds five profiles and refuses the sixth",
    async () => {
      await create("a", "b", "c", "d", "e");
      await expect(store.createProfile("f", passwordFor("f"))).rejects.toThrow(
        "Unable to create profile",
      );
      expect(await storedProfileIds()).toEqual(["a", "b", "c", "d", "e"]);
      await store.unlock("f", passwordFor("f")).then(
        () => {
          throw new Error("The refused profile must not exist");
        },
        (error: unknown) =>
          expect((error as Error).message).toBe("Unable to unlock wallet"),
      );
    },
    slow,
  );

  test(
    "U4 household: two concurrent creates at four profiles leave exactly five",
    async () => {
      await create("a", "b", "c", "d");
      const results = await Promise.allSettled([
        store.createProfile("e", passwordFor("e")),
        store.createProfile("f", passwordFor("f")),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(
        results.filter(
          (r) =>
            r.status === "rejected" &&
            (r.reason as Error).message === "Unable to create profile",
        ),
      ).toHaveLength(1);
      expect(await storedProfileIds()).toHaveLength(5);
    },
    slow,
  );

  test(
    "U4 household: a duplicate profile does not use up a slot and the cap error is the generic one",
    async () => {
      await create("a", "b");
      await expect(store.createProfile("a", passwordFor("a"))).rejects.toThrow(
        "Unable to create profile",
      );
      expect(await storedProfileIds()).toEqual(["a", "b"]);
    },
    slow,
  );

  test(
    "U4 household: listProfiles returns sorted IDs only and needs no unlock",
    async () => {
      expect(await store.listProfiles()).toEqual([]);
      await create("tara", "meera");
      store.lock();
      const profiles = await store.listProfiles();
      expect(profiles).toEqual(["meera", "tara"]);
      expect(profiles.every((id) => typeof id === "string")).toBe(true);
      expect(JSON.stringify(profiles)).not.toMatch(/TEST_PRIV_|salt|key/i);
    },
    slow,
  );
});

describe("CONS-05 wallet side", () => {
  test(
    "CONS-05: switching needs the other profile's password and drops the first profile",
    async () => {
      await create("a", "b");
      await store.unlock("a", passwordFor("a"));
      await store.isSharingLocked("a");
      await expect(store.unlock("b", passwordFor("a"))).rejects.toThrow(
        "Unable to unlock wallet",
      );
      await expectWalletLocked("a");
      await expectWalletLocked("b");
      await store.unlock("a", passwordFor("a"));
      await store.unlock("b", passwordFor("b"));
      await expectWalletLocked("a");
      expect(await store.isSharingLocked("b")).toBe(false);
    },
    slow,
  );

  test(
    "CONS-05: after a switch the first profile cannot list, store, sign or lock sharing",
    async () => {
      await create("a", "b");
      await store.unlock("a", passwordFor("a"));
      await store.storeCredential("a", "TEST_PRIV_HOUSEHOLD_CREDENTIAL_A");
      await store.unlock("b", passwordFor("b"));
      const data = new TextEncoder().encode("TEST_PRIV_HOUSEHOLD_DATA");
      await expect(store.listCredentials("a")).rejects.toThrow("Wallet locked");
      await expect(
        store.storeCredential("a", "TEST_PRIV_HOUSEHOLD_CREDENTIAL_A2"),
      ).rejects.toThrow("Wallet locked");
      await expect(store.sign("a", data)).rejects.toThrow("Wallet locked");
      await expect(store.lockSharing("a")).rejects.toThrow("Wallet locked");
      expect(await store.listCredentials("b")).toEqual([]);
    },
    slow,
  );

  test(
    "CONS-05: createProfile and a failed unlock also end the active session",
    async () => {
      await create("a");
      await store.unlock("a", passwordFor("a"));
      await store.createProfile("b", passwordFor("b"));
      await expectWalletLocked("a");
      await store.unlock("a", passwordFor("a"));
      await expect(store.unlock("a", passwordFor("b"))).rejects.toThrow(
        "Unable to unlock wallet",
      );
      await expectWalletLocked("a");
    },
    slow,
  );

  test(
    "CONS-05: a read started under the first profile fails with a fixed error once the wallet switches",
    async () => {
      await create("a", "b");
      await store.unlock("a", passwordFor("a"));
      await store.storeCredential("a", "TEST_PRIV_HOUSEHOLD_CREDENTIAL_A");
      const stale = settle(store.listCredentials("a"));
      await store.unlock("b", passwordFor("b"));
      const error = await stale;
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toBe("Wallet locked");
      expect(JSON.stringify(error?.message)).not.toMatch(/TEST_PRIV_|"a"/);
      expect(await store.listCredentials("b")).toEqual([]);
    },
    slow,
  );

  test(
    "CONS-05: a signature requested under the first profile fails once the wallet switches",
    async () => {
      await create("a", "b");
      await store.unlock("a", passwordFor("a"));
      const data = new TextEncoder().encode("TEST_PRIV_HOUSEHOLD_DATA");
      const stale = settle(store.sign("a", data));
      await store.unlock("b", passwordFor("b"));
      expect((await stale)?.message).toBe("Wallet locked");
      expect((await store.sign("b", data)).byteLength).toBeGreaterThan(0);
    },
    slow,
  );

  test(
    "CONS-05: a presentation started under the first profile fails with a fixed error once the wallet switches",
    async () => {
      await create("a", "b");
      await store.unlock("a", passwordFor("a"));
      let release!: (value: string[]) => void;
      const gate = new Promise<string[]>((resolve) => {
        release = resolve;
      });
      const listing = vi
        .spyOn(store, "listCredentials")
        .mockImplementationOnce(() => gate);
      const stale = settle(
        buildPresentation(store, "a", {
          approvedClaims: ["full_name"],
          audience: "urn:svagrant:hospital",
          nonce: crypto.randomUUID(),
        }),
      );
      await vi.waitFor(() => expect(listing).toHaveBeenCalledTimes(1));
      await store.unlock("b", passwordFor("b"));
      release([]);
      const error = await stale;
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toBe("Wallet locked");
      await expectWalletLocked("a");
    },
    slow,
  );

  test(
    "CONS-05: a credential request started under the first profile stores nothing once the wallet switches",
    async () => {
      await create("a", "b");
      await store.unlock("a", passwordFor("a"));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = false;
      const stale = settle(
        requestCredential(store, "a", {
          url: "https://issuer.synthetic.test",
          identifier: "https://issuer.synthetic.test",
          preAuthorizedCode: "unused",
          fetch: async () => {
            started = true;
            await gate;
            return new Response(
              JSON.stringify({ credential: "TEST_PRIV_HOUSEHOLD_ISSUED" }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        }),
      );
      await vi.waitFor(() => expect(started).toBe(true));
      await store.unlock("b", passwordFor("b"));
      release();
      expect((await stale)?.message).toBe("Wallet locked");
      expect(await store.listCredentials("b")).toEqual([]);
      await store.unlock("a", passwordFor("a"));
      expect(await store.listCredentials("a")).toEqual([]);
    },
    slow,
  );

  test(
    "CONS-05: a switch drops the first profile's key material from memory",
    async () => {
      await create("a", "b");
      await store.unlock("a", passwordFor("a"));
      const internals = store as unknown as { active?: { profileId: string } };
      expect(internals.active?.profileId).toBe("a");
      await store.unlock("b", passwordFor("b"));
      expect(internals.active?.profileId).toBe("b");
      store.lock();
      expect(internals.active).toBeUndefined();
    },
    slow,
  );

  test(
    "CONS-05: the same profile unlocked again does not revive an earlier request",
    async () => {
      await create("a");
      await store.unlock("a", passwordFor("a"));
      const stale = settle(store.listCredentials("a"));
      store.lock();
      await store.unlock("a", passwordFor("a"));
      expect((await stale)?.message).toBe("Wallet locked");
    },
    slow,
  );
});
