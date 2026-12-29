import { SharingLockedError } from "./present.js";
export {
  fetchRequest,
  parseRequestUri,
  verifyRequestObject,
  spkiFingerprint,
  RequestError,
  type RequestErrorCode,
  type RequestTrust,
  type TrustedRequestVerifier,
  type VerifiedRequest,
  type VerificationOptions,
} from "./request.js";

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

interface OpenedProfile {
  encryptionKey: CryptoKey;
  privateJwk: JsonWebKey;
  sharingLocked: boolean;
}

// The lock flag rides inside the encrypted private-key payload as an extra
// member next to the JWK, so changing it needs the password-derived key. A
// payload without the member (every profile written before the lock existed)
// reads as not locked.
const sharingLockedMember = "svagrantSharingLocked";

export interface WalletStoreOptions {
  databaseName?: string;
  indexedDB?: IDBFactory;
}

const iterations = 600_000;
// UIDAI's Aadhaar App allows up to five profiles per wallet (task U4).
const maxProfiles = 5;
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

function sameRecord(a: EncryptedRecord, b: EncryptedRecord): boolean {
  const left = new Uint8Array(a.ciphertext);
  const right = new Uint8Array(b.ciphertext);
  return (
    a.iv.length === b.iv.length &&
    a.iv.every((byte, index) => byte === b.iv[index]) &&
    left.length === right.length &&
    left.every((byte, index) => byte === right[index])
  );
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
      await this.insertProfile(profile);
      return publicJwk;
    } catch {
      throw new Error("Unable to create profile");
    }
  }

  // Count and insert share one readwrite transaction, so two concurrent
  // creates cannot both pass at four profiles. A duplicate ID aborts it too.
  private async insertProfile(profile: StoredProfile): Promise<void> {
    const database = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("profiles", "readwrite");
      const profiles = transaction.objectStore("profiles");
      const count = profiles.count();
      count.onsuccess = () => {
        if (count.result >= maxProfiles) transaction.abort();
        else profiles.add(profile);
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(new Error("Wallet storage failed"));
      transaction.onabort = () => reject(new Error("Wallet storage failed"));
    });
  }

  // Profile IDs are public: a picker must list them before anyone signs in.
  async listProfiles(): Promise<string[]> {
    const keys = (await this.request(
      "profiles",
      "readonly",
      (store) => store.getAllKeys() as IDBRequest<unknown>,
    )) as unknown[];
    return keys.filter((key): key is string => typeof key === "string").sort();
  }

  async unlock(profileId: string, password: string): Promise<void> {
    this.lock();
    const epoch = this.epoch;
    try {
      const profile = await this.loadProfile(profileId);
      const { encryptionKey, privateJwk } = await this.openProfile(
        profile,
        password,
      );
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

  private async loadProfile(profileId: string): Promise<StoredProfile> {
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
    return profile;
  }

  private async readPayload(
    profile: StoredProfile,
    encryptionKey: CryptoKey,
  ): Promise<{ privateJwk: JsonWebKey; sharingLocked: boolean }> {
    const payload = JSON.parse(
      await decrypt(encryptionKey, profile.privateKey, [
        "profile",
        profile.profileId,
      ]),
    ) as JsonWebKey & { [sharingLockedMember]?: unknown };
    const { [sharingLockedMember]: flag, ...privateJwk } = payload;
    return { privateJwk, sharingLocked: flag === true };
  }

  // The one password proof: derive the key from the password and the stored
  // salt, then decrypt the stored private key. Wrong passwords throw here.
  private async openProfile(
    profile: StoredProfile,
    password: string,
  ): Promise<OpenedProfile> {
    const encryptionKey = await deriveKey(password, profile.salt);
    return {
      encryptionKey,
      ...(await this.readPayload(profile, encryptionKey)),
    };
  }

  // Replaces only the encrypted private-key record, in one readwrite
  // transaction, and only if it is still the record the new payload was built
  // from. Salt, iteration count and public JWK are never rewritten.
  private async replacePrivateKey(
    profileId: string,
    expected: EncryptedRecord,
    next: EncryptedRecord,
    ensureCurrent: () => void,
  ): Promise<void> {
    const database = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("profiles", "readwrite");
      const profiles = transaction.objectStore("profiles");
      const read = profiles.get(profileId);
      read.onsuccess = () => {
        try {
          ensureCurrent();
          const current = read.result as StoredProfile | undefined;
          if (!current || !sameRecord(current.privateKey, expected))
            throw new Error("Profile changed");
          profiles.put({ ...current, privateKey: next });
        } catch {
          transaction.abort();
        }
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(new Error("Wallet storage failed"));
      transaction.onabort = () => reject(new Error("Wallet storage failed"));
    });
  }

  private async writeSharingLocked(
    session: ActiveProfile,
    epoch: number,
    profile: StoredProfile,
    encryptionKey: CryptoKey,
    privateJwk: JsonWebKey,
    locked: boolean,
  ): Promise<void> {
    const payload = locked
      ? { ...privateJwk, [sharingLockedMember]: true }
      : privateJwk;
    const next = await encrypt(encryptionKey, JSON.stringify(payload), [
      "profile",
      profile.profileId,
    ]);
    await this.replacePrivateKey(
      profile.profileId,
      profile.privateKey,
      next,
      () => this.ensureCurrent(session, epoch),
    );
    this.ensureCurrent(session, epoch);
  }

  async lockSharing(profileId: string): Promise<void> {
    const session = this.requireActive(profileId);
    const epoch = this.epoch;
    try {
      const profile = await this.loadProfile(profileId);
      const { privateJwk, sharingLocked } = await this.readPayload(
        profile,
        session.encryptionKey,
      );
      this.ensureCurrent(session, epoch);
      if (sharingLocked) return;
      await this.writeSharingLocked(
        session,
        epoch,
        profile,
        session.encryptionKey,
        privateJwk,
        true,
      );
    } catch {
      this.ensureCurrent(session, epoch);
      throw new Error("Unable to lock sharing");
    }
  }

  // Locking is the safe direction and needs no password. Unlocking always
  // re-checks the password, however recently the wallet itself was unlocked.
  async unlockSharing(profileId: string, password: string): Promise<void> {
    const session = this.requireActive(profileId);
    const epoch = this.epoch;
    try {
      const profile = await this.loadProfile(profileId);
      const { encryptionKey, privateJwk, sharingLocked } =
        await this.openProfile(profile, password);
      this.ensureCurrent(session, epoch);
      if (!sharingLocked) return;
      await this.writeSharingLocked(
        session,
        epoch,
        profile,
        encryptionKey,
        privateJwk,
        false,
      );
    } catch {
      this.ensureCurrent(session, epoch);
      throw new Error("Unable to unlock sharing");
    }
  }

  // Read from storage every time: another tab may have stopped sharing since
  // this one unlocked. A record that cannot be read allows nothing.
  async isSharingLocked(profileId: string): Promise<boolean> {
    const session = this.requireActive(profileId);
    const epoch = this.epoch;
    try {
      const profile = await this.loadProfile(profileId);
      const { sharingLocked } = await this.readPayload(
        profile,
        session.encryptionKey,
      );
      this.ensureCurrent(session, epoch);
      return sharingLocked;
    } catch {
      this.ensureCurrent(session, epoch);
      throw new Error("Unable to read sharing state");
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
    // Copied before the first wait, so the caller cannot change what is signed.
    const bytes = new Uint8Array(data);
    const stopped = await this.isSharingLocked(profileId);
    this.ensureCurrent(session, epoch);
    if (stopped) throw new SharingLockedError();
    try {
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        session.signingKey,
        bytes,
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
  SharingLockedError,
  requestCredential,
  buildPresentation,
  sendPresentation,
  sendVerifiedPresentation,
} from "./present.js";
