import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test } from "vitest";

import { WalletStore } from "../src/index.js";

interface CipherRecord {
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}
interface ProfileRecord {
  profileId: string;
  salt: Uint8Array<ArrayBuffer>;
  iterations: number;
  privateKey: CipherRecord;
  publicJwk: JsonWebKey;
}
interface CredentialRecord extends CipherRecord {
  id: string;
  profileId: string;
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

async function records<T>(storeName: string): Promise<T[]> {
  const request = factory.open(databaseName, 1);
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("Test database open failed"));
  });
  try {
    return await new Promise<T[]>((resolve, reject) => {
      const transaction = database.transaction(storeName, "readonly");
      const query = transaction.objectStore(storeName).getAll() as IDBRequest<
        T[]
      >;
      transaction.oncomplete = () => resolve(query.result);
      transaction.onabort = () =>
        reject(new Error("Test database read failed"));
    });
  } finally {
    database.close();
  }
}

async function decryptPrivateJwk(
  profile: ProfileRecord,
  password: string,
): Promise<JsonWebKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: profile.salt,
      iterations: profile.iterations,
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: profile.privateKey.iv,
      additionalData: new TextEncoder().encode(
        JSON.stringify(["profile", profile.profileId]),
      ),
    },
    key,
    profile.privateKey.ciphertext,
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as JsonWebKey;
}

test("PRIV-06 groundwork: raw IndexedDB has no credential marker or private scalar", async () => {
  await wallet.createProfile("meera", meeraPassword);
  await wallet.unlock("meera", meeraPassword);
  await wallet.storeCredential("meera", marker);
  const profiles = await records<ProfileRecord>("profiles");
  const credentials = await records<CredentialRecord>("credentials");
  const privateJwk = await decryptPrivateJwk(profiles[0]!, meeraPassword);
  expect(typeof privateJwk.d).toBe("string");
  const raw = JSON.stringify(
    [profiles, credentials],
    (_key, value: unknown) => {
      if (value instanceof ArrayBuffer || value instanceof Uint8Array)
        return new TextDecoder().decode(value);
      return value;
    },
  );
  expect(raw.includes(marker)).toBe(false);
  expect(raw.includes(privateJwk.d!)).toBe(false);
  expect("d" in profiles[0]!.publicJwk).toBe(false);
  expect(await wallet.listCredentials("meera")).toEqual([marker]);
});

test("CONS-05 groundwork: wrong password fails generically and leaves the wallet locked", async () => {
  await wallet.createProfile("meera", meeraPassword);
  await wallet.unlock("meera", meeraPassword);
  await expect(wallet.unlock("meera", taraPassword)).rejects.toThrow(
    "Unable to unlock wallet",
  );
  await expect(wallet.listCredentials("meera")).rejects.toThrow(
    "Wallet locked",
  );
});

test("PRIV-06 groundwork: the unlocked signing key cannot be exported", async () => {
  await wallet.createProfile("meera", meeraPassword);
  await wallet.unlock("meera", meeraPassword);
  const session = Reflect.get(wallet, "active") as { signingKey: CryptoKey };
  expect(session.signingKey.extractable).toBe(false);
  await expect(
    crypto.subtle.exportKey("jwk", session.signingKey).then(() => "exported"),
  ).rejects.toThrow();
});

test("CONS-05 groundwork: lock prevents signing, storing and listing", async () => {
  const publicJwk = await wallet.createProfile("meera", meeraPassword);
  await wallet.unlock("meera", meeraPassword);
  const data = new TextEncoder().encode("holder-proof");
  const signature = await wallet.sign("meera", data);
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    publicJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  expect(
    await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      signature,
      data,
    ),
  ).toBe(true);
  wallet.lock();
  expect(Reflect.get(wallet, "active") === undefined).toBe(true);
  await expect(wallet.sign("meera", data)).rejects.toThrow("Wallet locked");
  await expect(wallet.listCredentials("meera")).rejects.toThrow(
    "Wallet locked",
  );
  await expect(wallet.storeCredential("meera", marker)).rejects.toThrow(
    "Wallet locked",
  );
});

test("CONS-05 groundwork: Tara unlock locks Meera and cannot decrypt Meera records", async () => {
  await wallet.createProfile("meera", meeraPassword);
  await wallet.createProfile("tara", taraPassword);
  await wallet.unlock("meera", meeraPassword);
  await wallet.storeCredential("meera", marker);
  await wallet.unlock("tara", taraPassword);
  await expect(wallet.listCredentials("meera")).rejects.toThrow(
    "Wallet locked",
  );
  expect(await wallet.listCredentials("tara")).toEqual([]);
  await expect(wallet.unlock("meera", taraPassword)).rejects.toThrow(
    "Unable to unlock wallet",
  );
  await wallet.unlock("meera", meeraPassword);
  expect(await wallet.listCredentials("meera")).toEqual([marker]);
  const profiles = await records<ProfileRecord>("profiles");
  expect(profiles).toHaveLength(2);
  expect(Array.from(profiles[0]!.salt)).not.toEqual(
    Array.from(profiles[1]!.salt),
  );
  expect(profiles[0]!.publicJwk).not.toEqual(profiles[1]!.publicJwk);
});

test("PRIV-06 groundwork: repeated credential writes use different AES-GCM IVs", async () => {
  await wallet.createProfile("meera", meeraPassword);
  await wallet.unlock("meera", meeraPassword);
  await wallet.storeCredential("meera", marker);
  await wallet.storeCredential("meera", marker);
  const stored = await records<CredentialRecord>("credentials");
  expect(stored).toHaveLength(2);
  expect(stored[0]!.iv).toHaveLength(12);
  expect(stored[1]!.iv).toHaveLength(12);
  expect(Array.from(stored[0]!.iv)).not.toEqual(Array.from(stored[1]!.iv));
  expect(new Uint8Array(stored[0]!.ciphertext)).not.toEqual(
    new Uint8Array(stored[1]!.ciphertext),
  );
});

test("PRIV-06 groundwork: persisted PBKDF2 metadata requires 600000 iterations and a 16-byte salt", async () => {
  await wallet.createProfile("meera", meeraPassword);
  const [profile] = await records<ProfileRecord>("profiles");
  expect(profile!.iterations).toBe(600_000);
  expect(profile!.salt).toHaveLength(16);
});

test("CONS-05 groundwork: lock cancels an unfinished unlock", async () => {
  await wallet.createProfile("meera", meeraPassword);
  const pending = wallet.unlock("meera", meeraPassword);
  wallet.lock();
  await expect(pending).rejects.toThrow("Unable to unlock wallet");
  await expect(wallet.listCredentials("meera")).rejects.toThrow(
    "Wallet locked",
  );
});
