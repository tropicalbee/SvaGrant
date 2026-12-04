interface EncryptedRecord {
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

interface StoredProfile {
  profileId: string;
  salt: Uint8Array<ArrayBuffer>;
  iterations: number;
  privateKey: EncryptedRecord;
  publicJwk: JsonWebKey;
}

interface StoredCredential extends EncryptedRecord {
  id: string;
  profileId: string;
}

interface ActiveProfile {
  profileId: string;
  encryptionKey: CryptoKey;
  signingKey: CryptoKey;
  publicJwk: JsonWebKey;
}

export interface WalletStoreOptions {
  databaseName?: string;
  indexedDB?: IDBFactory;
}

const iterations = 600_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function deriveKey(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encrypt(
  key: CryptoKey,
  plaintext: string,
  context: string[],
): Promise<EncryptedRecord> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: encoder.encode(JSON.stringify(context)),
    },
    key,
    encoder.encode(plaintext),
  );
  return { iv, ciphertext };
}

async function decrypt(
  key: CryptoKey,
  record: EncryptedRecord,
  context: string[],
): Promise<string> {
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: record.iv,
      additionalData: encoder.encode(JSON.stringify(context)),
    },
    key,
    record.ciphertext,
  );
  return decoder.decode(plaintext);
}

export class WalletStore {
  private active: ActiveProfile | undefined;
  private epoch = 0;
  private database: Promise<IDBDatabase> | undefined;
  private readonly factory: IDBFactory;
  private readonly databaseName: string;

  constructor(options: WalletStoreOptions = {}) {
    this.factory = options.indexedDB ?? globalThis.indexedDB;
    this.databaseName = options.databaseName ?? "svagrant-wallet-v1";
  }

  private open(): Promise<IDBDatabase> {
    this.database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(this.databaseName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("profiles", { keyPath: "profileId" });
        const credentials = db.createObjectStore("credentials", {
          keyPath: "id",
        });
        credentials.createIndex("byProfile", "profileId");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error("Wallet storage failed"));
      request.onblocked = () => reject(new Error("Wallet storage unavailable"));
    });
    return this.database;
  }

  private async request(
    storeName: string,
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<unknown>,
  ): Promise<unknown> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const request = action(transaction.objectStore(storeName));
      let result: unknown;
      request.onsuccess = () => {
        result = request.result;
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(new Error("Wallet storage failed"));
      transaction.onabort = () => reject(new Error("Wallet storage failed"));
    });
  }

  private requireActive(profileId: string): ActiveProfile {
    if (!this.active || this.active.profileId !== profileId)
      throw new Error("Wallet locked");
    return this.active;
  }

  private ensureCurrent(session: ActiveProfile, epoch: number): void {
    if (this.active !== session || this.epoch !== epoch)
      throw new Error("Wallet locked");
  }

  async createProfile(
    profileId: string,
    password: string,
  ): Promise<JsonWebKey> {
    if (!profileId || !password) throw new Error("Unable to create profile");
    this.lock();
    try {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveKey(password, salt);
      const pair = await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const privateKey = await encrypt(key, JSON.stringify(privateJwk), [
        "profile",
        profileId,
      ]);
      const profile: StoredProfile = {
        profileId,
        salt,
        iterations,
        privateKey,
        publicJwk,
      };
      await this.request(
        "profiles",
        "readwrite",
        (store) => store.add(profile) as IDBRequest<unknown>,
      );
      return publicJwk;
    } catch {
      throw new Error("Unable to create profile");
    }
  }

  async unlock(profileId: string, password: string): Promise<void> {
    this.lock();
    const epoch = this.epoch;
    try {
      const profile = (await this.request(
        "profiles",
        "readonly",
        (store) => store.get(profileId) as IDBRequest<unknown>,
      )) as StoredProfile | undefined;
      if (
        !profile ||
        profile.profileId !== profileId ||
        profile.iterations !== iterations ||
        profile.salt.length !== 16
      )
        throw new Error("Invalid profile");
      const encryptionKey = await deriveKey(password, profile.salt);
      const privateJwk = JSON.parse(
        await decrypt(encryptionKey, profile.privateKey, [
          "profile",
          profileId,
        ]),
      ) as JsonWebKey;
      const signingKey = await crypto.subtle.importKey(
        "jwk",
        privateJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      if (this.epoch !== epoch) throw new Error("Wallet locked");
      this.active = {
        profileId,
        encryptionKey,
        signingKey,
        publicJwk: {
          kty: privateJwk.kty,
          crv: privateJwk.crv,
          x: privateJwk.x,
          y: privateJwk.y,
        },
      };
    } catch {
      if (this.epoch === epoch) this.lock();
      throw new Error("Unable to unlock wallet");
    }
  }

  lock(): void {
    this.epoch += 1;
    this.active = undefined;
  }

  async withUnlockedProfile<T>(
    profileId: string,
    operation: (publicJwk: JsonWebKey, ensureCurrent: () => void) => Promise<T>,
  ): Promise<T> {
    const session = this.requireActive(profileId);
    const epoch = this.epoch;
    const ensureCurrent = () => this.ensureCurrent(session, epoch);
    try {
      const result = await operation({ ...session.publicJwk }, ensureCurrent);
      ensureCurrent();
      return result;
    } catch (error) {
      ensureCurrent();
      throw error;
    }
  }

  async storeCredential(profileId: string, sdJwt: string): Promise<void> {
    const session = this.requireActive(profileId);
    const epoch = this.epoch;
    try {
      const id = crypto.randomUUID();
      const encrypted = await encrypt(session.encryptionKey, sdJwt, [
        "credential",
        profileId,
        id,
      ]);
      this.ensureCurrent(session, epoch);
      const record: StoredCredential = { id, profileId, ...encrypted };
      await this.request("credentials", "readwrite", (store) => {
        this.ensureCurrent(session, epoch);
        return store.add(record) as IDBRequest<unknown>;
      });
      this.ensureCurrent(session, epoch);
    } catch {
      this.ensureCurrent(session, epoch);
      throw new Error("Unable to store credential");
    }
  }

  async listCredentials(profileId: string): Promise<string[]> {
    const session = this.requireActive(profileId);
    const epoch = this.epoch;
    try {
      const records = (await this.request(
        "credentials",
        "readonly",
        (store) =>
          store.index("byProfile").getAll(profileId) as IDBRequest<unknown>,
      )) as StoredCredential[];
      const credentials = await Promise.all(
        records.map((record) =>
          decrypt(session.encryptionKey, record, [
            "credential",
            profileId,
            record.id,
          ]),
        ),
      );
      this.ensureCurrent(session, epoch);
      return credentials;
    } catch {
      this.ensureCurrent(session, epoch);
      throw new Error("Unable to read credentials");
    }
  }

  async sign(
    profileId: string,
    data: Uint8Array<ArrayBuffer>,
  ): Promise<ArrayBuffer> {
    const session = this.requireActive(profileId);
    const epoch = this.epoch;
    try {
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        session.signingKey,
        data,
      );
      this.ensureCurrent(session, epoch);
      return signature;
    } catch {
      this.ensureCurrent(session, epoch);
      throw new Error("Unable to sign");
    }
  }

  async close(): Promise<void> {
    this.lock();
    const database = this.database;
    this.database = undefined;
    if (database) (await database).close();
  }
}

export {
  requestCredential,
  buildPresentation,
  sendPresentation,
} from "./present.js";
