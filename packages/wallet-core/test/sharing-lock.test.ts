import { mkdir, mkdtemp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { IDBFactory } from "fake-indexeddb";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import { buildIssuerApp } from "../../../services/synthetic-issuer/src/app.js";
import {
  SharingLockedError,
  WalletStore,
  buildPresentation,
  requestCredential,
} from "../src/index.js";

interface ProfileRecord {
  profileId: string;
  salt: Uint8Array<ArrayBuffer>;
  iterations: number;
  privateKey: { iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };
  publicJwk: JsonWebKey;
}

let issuer: Awaited<ReturnType<typeof buildIssuerApp>>;
let store: WalletStore;
let factory: IDBFactory;
let databaseName: string;
const issuerUrl = "https://issuer.synthetic.test";
const offerSecret = "ISS-AUTH-sharing-offer-" + "x".repeat(32);
const audience = "TEST_PRIV_SHARING_AUDIENCE_urn:svagrant:hospital";
const nonce = "TEST_PRIV_SHARING_NONCE_" + crypto.randomUUID();
const approvedClaims = ["full_name", "age_over_18"];
const password = "TEST_PRIV_SHARING_PASSWORD_A41";
const otherPassword = "TEST_PRIV_SHARING_PASSWORD_B72";

const issuerFetch: typeof fetch = async (input, init) => {
  const payload = JSON.parse(init!.body as string) as Record<string, unknown>;
  const response = await issuer.inject({
    method: "POST",
    url: new URL(input instanceof Request ? input.url : input).pathname,
    headers: {
      authorization: new Headers(init?.headers).get("authorization") ?? "",
    },
    payload,
  });
  return new Response(response.body, {
    status: response.statusCode,
    headers: { "content-type": "application/json" },
  });
};

beforeAll(async () => {
  const scratch = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../.scratch",
  );
  await mkdir(scratch, { recursive: true });
  issuer = await buildIssuerApp({
    keyDirectory: await mkdtemp(join(scratch, "U6-SHARING-LOCK-")),
    issuer: issuerUrl,
    offerSecret,
    profilesFile: fileURLToPath(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
    ),
    logStream: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  });
});
afterAll(async () => {
  await issuer.close();
});
beforeEach(async () => {
  factory = new IDBFactory();
  databaseName = crypto.randomUUID();
  store = new WalletStore({ indexedDB: factory, databaseName });
  await store.createProfile("meera", password);
  await store.unlock("meera", password);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store.close();
});

async function issue(target: WalletStore = store, profileId = "meera") {
  // Every wallet profile in these tests is issued the one synthetic identity.
  const offer = await issuer.inject({
    method: "POST",
    url: "/offers",
    headers: { authorization: `Bearer ${offerSecret}` },
    payload: { profile_id: "meera", holder_ref: "a".repeat(64) },
  });
  expect(offer.statusCode).toBe(201);
  await requestCredential(target, profileId, {
    url: issuerUrl,
    identifier: issuerUrl,
    preAuthorizedCode: offer.json<{ pre_authorized_code: string }>()
      .pre_authorized_code,
    fetch: issuerFetch,
  });
}
function present(
  target: WalletStore = store,
  profileId = "meera",
  overrides = {},
) {
  return buildPresentation(target, profileId, {
    approvedClaims,
    audience,
    nonce,
    ...overrides,
  });
}
async function profileRecord(): Promise<ProfileRecord> {
  const open = factory.open(databaseName, 1);
  const database = await new Promise<IDBDatabase>((resolveOpen, reject) => {
    open.onsuccess = () => resolveOpen(open.result);
    open.onerror = () => reject(new Error("open failed"));
  });
  try {
    return await new Promise<ProfileRecord>((resolveGet, reject) => {
      const request = database
        .transaction("profiles", "readonly")
        .objectStore("profiles")
        .get("meera");
      request.onsuccess = () => resolveGet(request.result as ProfileRecord);
      request.onerror = () => reject(new Error("read failed"));
    });
  } finally {
    database.close();
  }
}
async function reopen(): Promise<WalletStore> {
  await store.close();
  store = new WalletStore({ indexedDB: factory, databaseName });
  return store;
}
async function expectLocked(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(SharingLockedError);
  return error as SharingLockedError;
}

describe("U6 sharing lock", () => {
  test("U6 sharing lock: a locked profile refuses to present before any credential is read or signed", async () => {
    await issue();
    await store.lockSharing("meera");
    const list = vi.spyOn(store, "listCredentials");
    const sign = vi.spyOn(store, "sign");
    const network = vi.spyOn(globalThis, "fetch");
    const error = await expectLocked(present());
    expect(error.code).toBe("SHARING_LOCKED");
    expect(error.message).toBe("Sharing locked");
    expect(error.message).not.toBe("Unable to build presentation");
    expect(list).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });

  test("U6 sharing lock: the refusal comes before request validation", async () => {
    await store.lockSharing("meera");
    await expectLocked(present(store, "meera", { approvedClaims: [] }));
    await expectLocked(present(store, "meera", { audience: "" }));
  });

  test("U6 sharing lock: WalletStore.sign refuses while locked and signs after unlocking sharing", async () => {
    const data = new TextEncoder().encode("TEST_PRIV_SHARING_DATA");
    await store.lockSharing("meera");
    await expectLocked(store.sign("meera", data));
    await store.unlockSharing("meera", password);
    expect((await store.sign("meera", data)).byteLength).toBeGreaterThan(0);
  });

  test("U6 sharing lock: unlocking sharing needs the password even right after unlock", async () => {
    await issue();
    await store.lockSharing("meera");
    await store.unlock("meera", password);
    expect(await store.isSharingLocked("meera")).toBe(true);
    await expect(store.unlockSharing("meera", otherPassword)).rejects.toThrow(
      "Unable to unlock sharing",
    );
    expect(await store.isSharingLocked("meera")).toBe(true);
    await expectLocked(present());
    await store.unlockSharing("meera", password);
    expect(await store.isSharingLocked("meera")).toBe(false);
    expect(await present()).toContain("~");
  });

  test("U6 sharing lock: the lock survives lock(), a new login and a new store on the same database", async () => {
    await store.lockSharing("meera");
    store.lock();
    await store.unlock("meera", password);
    expect(await store.isSharingLocked("meera")).toBe(true);
    const fresh = await reopen();
    await fresh.unlock("meera", password);
    expect(await fresh.isSharingLocked("meera")).toBe(true);
  });

  test("U6 sharing lock: locking is idempotent and keeps the key and salt", async () => {
    await issue();
    const before = await profileRecord();
    await store.lockSharing("meera");
    await store.lockSharing("meera");
    const after = await profileRecord();
    expect(after.salt).toEqual(before.salt);
    expect(after.publicJwk).toEqual(before.publicJwk);
    expect(after.iterations).toBe(before.iterations);
    await expect(issue()).rejects.toThrow("Unable to request credential");
    expect(await store.listCredentials("meera")).toHaveLength(1);
    await store.unlockSharing("meera", password);
    expect(await present()).toContain("~");
  });

  test("U6 sharing lock: the flag is inside the encrypted payload, not a plain field", async () => {
    const before = await profileRecord();
    await store.lockSharing("meera");
    const after = await profileRecord();
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(
      JSON.stringify(after, (_key, value: unknown) =>
        value instanceof ArrayBuffer || ArrayBuffer.isView(value)
          ? "bytes"
          : value,
      ),
    ).not.toMatch(/shar|lock/i);
    expect(new Uint8Array(after.privateKey.ciphertext)).not.toEqual(
      new Uint8Array(before.privateKey.ciphertext),
    );
    // Writing a plain field into the record must not unlock anything.
    const open = factory.open(databaseName, 1);
    const database = await new Promise<IDBDatabase>((resolveOpen) => {
      open.onsuccess = () => resolveOpen(open.result);
    });
    await new Promise<void>((resolvePut) => {
      const transaction = database.transaction("profiles", "readwrite");
      transaction
        .objectStore("profiles")
        .put({ ...after, sharingLocked: false });
      transaction.oncomplete = () => resolvePut();
    });
    database.close();
    const fresh = await reopen();
    await fresh.unlock("meera", password);
    expect(await fresh.isSharingLocked("meera")).toBe(true);
  });

  test("U6 sharing lock: only the locked profile refuses, and it stays locked after a switch", async () => {
    await store.createProfile("tara", otherPassword);
    await store.unlock("tara", otherPassword);
    await issue(store, "tara");
    await store.unlock("meera", password);
    await issue();
    await store.lockSharing("meera");
    await store.unlock("tara", otherPassword);
    expect(await store.isSharingLocked("tara")).toBe(false);
    expect(await present(store, "tara")).toContain("~");
    await expect(store.isSharingLocked("meera")).rejects.toThrow(
      "Wallet locked",
    );
    await store.unlock("meera", password);
    await expectLocked(present());
  });

  test("U6 sharing lock: unlocking sharing is stored, a new store reads it as unlocked", async () => {
    await store.lockSharing("meera");
    await store.unlockSharing("meera", password);
    const fresh = await reopen();
    await fresh.unlock("meera", password);
    expect(await fresh.isSharingLocked("meera")).toBe(false);
  });

  test("U6 sharing lock: lock() while unlockSharing is deriving its key changes nothing", async () => {
    await store.lockSharing("meera");
    const realDerive = crypto.subtle.deriveKey.bind(crypto.subtle) as (
      ...args: unknown[]
    ) => Promise<CryptoKey>;
    let release!: () => void;
    const gate = new Promise<void>((open) => {
      release = open;
    });
    let derivationStarted!: () => void;
    const started = new Promise<void>((entered) => {
      derivationStarted = entered;
    });
    const spy = vi
      .spyOn(crypto.subtle, "deriveKey")
      .mockImplementation(async (...args: unknown[]) => {
        derivationStarted();
        await gate;
        return realDerive(...args);
      });
    try {
      const pending = store.unlockSharing("meera", password);
      // Observe the rejection now so it is never unhandled while the gate is open.
      const outcome = pending.then(
        () => "resolved",
        (error: unknown) => (error as Error).message,
      );
      await started;
      store.lock();
      release();
      expect(await outcome).toBe("Wallet locked");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    const fresh = await reopen();
    await fresh.unlock("meera", password);
    expect(await fresh.isSharingLocked("meera")).toBe(true);
  });

  test("U6 sharing lock: sharing state needs the unlocked profile", async () => {
    store.lock();
    await expect(store.isSharingLocked("meera")).rejects.toThrow(
      "Wallet locked",
    );
    await expect(store.lockSharing("meera")).rejects.toThrow("Wallet locked");
    await expect(store.unlockSharing("meera", password)).rejects.toThrow(
      "Wallet locked",
    );
  });

  async function secondTab(): Promise<WalletStore> {
    const other = new WalletStore({ indexedDB: factory, databaseName });
    await other.unlock("meera", password);
    return other;
  }

  test("ISSUE-070: stopping sharing in one tab stops an already unlocked second tab", async () => {
    await issue();
    const other = await secondTab();
    await store.lockSharing("meera");
    const list = vi.spyOn(other, "listCredentials");
    const signature = vi.spyOn(crypto.subtle, "sign");
    await expectLocked(present(other));
    await expectLocked(
      other.sign("meera", new TextEncoder().encode("TEST_PRIV_SHARING_DATA")),
    );
    expect(await other.isSharingLocked("meera")).toBe(true);
    expect(list).not.toHaveBeenCalled();
    expect(signature).not.toHaveBeenCalled();
    await other.close();
  });

  test("ISSUE-070: stop, start in another tab, then stop again in the first ends stopped", async () => {
    const other = await secondTab();
    await store.lockSharing("meera");
    await other.unlockSharing("meera", password);
    await store.lockSharing("meera");
    await other.close();
    const third = await secondTab();
    expect(await third.isSharingLocked("meera")).toBe(true);
    await third.close();
  });

  test.each(["gone", "unreadable"])(
    "ISSUE-070: a stored profile that is %s signs and presents nothing",
    async (damage) => {
      await issue();
      const record = await profileRecord();
      const open = factory.open(databaseName, 1);
      const database = await new Promise<IDBDatabase>((resolveOpen) => {
        open.onsuccess = () => resolveOpen(open.result);
      });
      await new Promise<void>((done) => {
        const transaction = database.transaction("profiles", "readwrite");
        const profiles = transaction.objectStore("profiles");
        if (damage === "gone") profiles.delete("meera");
        else
          profiles.put({
            ...record,
            privateKey: {
              iv: record.privateKey.iv,
              ciphertext: new ArrayBuffer(48),
            },
          });
        transaction.oncomplete = () => done();
      });
      database.close();
      const signature = vi.spyOn(crypto.subtle, "sign");
      const data = new TextEncoder().encode("TEST_PRIV_SHARING_DATA");
      for (const refused of [store.sign("meera", data), present()])
        await expect(refused).rejects.toThrow(/^Unable to read sharing state$/);
      expect(signature).not.toHaveBeenCalled();
    },
  );

  test("ISSUE-070: lock() while the stored flag is being read signs nothing", async () => {
    const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let release!: () => void;
    const gate = new Promise<void>((open) => {
      release = open;
    });
    let readStarted!: () => void;
    const started = new Promise<void>((entered) => {
      readStarted = entered;
    });
    vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      readStarted();
      await gate;
      return realDecrypt(...args);
    });
    const signature = vi.spyOn(crypto.subtle, "sign");
    const outcome = store
      .sign("meera", new TextEncoder().encode("TEST_PRIV_SHARING_DATA"))
      .then(
        () => "signed",
        (error: unknown) => (error as Error).message,
      );
    // Without a stored read there is no decrypt: do not hang on it.
    await Promise.race([started, outcome]);
    store.lock();
    release();
    expect(await outcome).toBe("Wallet locked");
    expect(signature).not.toHaveBeenCalled();
  });

  test("ISSUE-070: the bytes signed are the ones passed in, not a later change", async () => {
    const data = new TextEncoder().encode("TEST_PRIV_SHARING_DATA");
    const original = data.slice();
    const pending = store.sign("meera", data);
    data.fill(0);
    const key = await crypto.subtle.importKey(
      "jwk",
      (await profileRecord()).publicJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        await pending,
        original,
      ),
    ).toBe(true);
  });

  test("U6 sharing lock: errors carry no profile, claim, audience or nonce", async () => {
    await store.lockSharing("meera");
    const error = await expectLocked(present());
    const text = [
      error.message,
      error.code,
      JSON.stringify(error),
      String(error.stack).split("\n")[0],
    ].join(" ");
    for (const secret of ["TEST_PRIV_", audience, nonce, "meera", "full_name"])
      expect(text).not.toContain(secret);
  });

  test("U6 sharing lock: a profile written before this feature reads as not locked and presents", async () => {
    const encoder = new TextEncoder();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const material = await crypto.subtle.importKey(
      "raw",
      encoder.encode(otherPassword),
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: 600_000 },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: encoder.encode(JSON.stringify(["profile", "legacy"])),
      },
      key,
      encoder.encode(
        JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)),
      ),
    );
    const record = {
      profileId: "legacy",
      salt,
      iterations: 600_000,
      privateKey: { iv, ciphertext },
      publicJwk: await crypto.subtle.exportKey("jwk", pair.publicKey),
    };
    const open = factory.open(databaseName, 1);
    const database = await new Promise<IDBDatabase>((resolveOpen) => {
      open.onsuccess = () => resolveOpen(open.result);
    });
    await new Promise<void>((resolvePut) => {
      const transaction = database.transaction("profiles", "readwrite");
      transaction.objectStore("profiles").put(record);
      transaction.oncomplete = () => resolvePut();
    });
    database.close();
    await store.unlock("legacy", otherPassword);
    expect(await store.isSharingLocked("legacy")).toBe(false);
    await issue(store, "legacy");
    expect(await present(store, "legacy")).toContain("~");
    await store.lockSharing("legacy");
    await expectLocked(present(store, "legacy"));
  });
});
