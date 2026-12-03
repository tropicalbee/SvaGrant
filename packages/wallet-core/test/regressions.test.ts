import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test } from "vitest";

import { WalletStore } from "../src/index.js";

interface CredentialRecord {
  id: string;
  profileId: string;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

let factory: IDBFactory;
let databaseName: string;
let wallet: WalletStore;
const meeraPassword = "meera-local-password";
const taraPassword = "tara-local-password";
const marker = "synthetic.TEST_PRIVATE_CREDENTIAL_7F2A.signature";

beforeEach(() => {
  factory = new IDBFactory();
  databaseName = crypto.randomUUID();
  wallet = new WalletStore({ indexedDB: factory, databaseName });
});

afterEach(async () => {
  await wallet.close();
});

async function rawRequest<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const open = factory.open(databaseName, 1);
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(new Error("Test database open failed"));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction("credentials", mode);
      const request = action(transaction.objectStore("credentials"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () =>
        reject(new Error("Test database operation failed"));
    });
  } finally {
    database.close();
  }
}

async function rawCredentials(): Promise<CredentialRecord[]> {
  return rawRequest(
    "readonly",
    (store) => store.getAll() as IDBRequest<CredentialRecord[]>,
  );
}

async function prepareMeera(): Promise<void> {
  await wallet.createProfile("meera", meeraPassword);
  await wallet.unlock("meera", meeraPassword);
  await wallet.storeCredential("meera", marker);
}

test("CONS-05 groundwork: an existing profile cannot be replaced with another password", async () => {
  await prepareMeera();
  await expect(
    wallet.createProfile("meera", taraPassword).then(() => "created"),
  ).rejects.toThrow("Unable to create profile");
  await wallet.unlock("meera", meeraPassword);
  expect(await wallet.listCredentials("meera")).toEqual([marker]);
});

test("CONS-05 groundwork: lock cancels a pending store before any new record is written", async () => {
  await prepareMeera();
  const pending = wallet.storeCredential(
    "meera",
    "synthetic.TEST_PRIVATE_SECOND.signature",
  );
  wallet.lock();
  await expect(pending).rejects.toThrow("Wallet locked");
  const stored = await rawCredentials();
  expect(stored).toHaveLength(1);
  await wallet.unlock("meera", meeraPassword);
  expect(await wallet.listCredentials("meera")).toEqual([marker]);
});

test("CONS-05 groundwork: lock withholds a pending credential-list result", async () => {
  await prepareMeera();
  const pending = wallet.listCredentials("meera").then(() => "read");
  wallet.lock();
  await expect(pending).rejects.toThrow("Wallet locked");
});

test("CONS-05 groundwork: lock withholds a pending signature", async () => {
  await prepareMeera();
  const pending = wallet
    .sign("meera", new TextEncoder().encode("holder-proof"))
    .then(() => "signed");
  wallet.lock();
  await expect(pending).rejects.toThrow("Wallet locked");
});

test("CONS-05 groundwork: Meera ciphertext relabeled as Tara cannot be decrypted by Tara", async () => {
  await wallet.createProfile("tara", taraPassword);
  await prepareMeera();
  const [original] = await rawCredentials();
  await rawRequest(
    "readwrite",
    (store) =>
      store.put({ ...original!, profileId: "tara" }) as IDBRequest<unknown>,
  );
  await wallet.unlock("tara", taraPassword);
  await expect(
    wallet.listCredentials("tara").then(() => "read"),
  ).rejects.toThrow("Unable to read credentials");
});

test("PRIV-06 groundwork: authenticated record ID prevents same-profile ciphertext substitution", async () => {
  await prepareMeera();
  const [original] = await rawCredentials();
  await rawRequest(
    "readwrite",
    (store) =>
      store.put({
        ...original!,
        id: crypto.randomUUID(),
      }) as IDBRequest<unknown>,
  );
  await expect(
    wallet.listCredentials("meera").then(() => "read"),
  ).rejects.toThrow("Unable to read credentials");
});
