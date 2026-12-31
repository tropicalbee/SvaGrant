// Stands in for @svagrant/wallet-core in the scripted demo (vite.config.ts).
// No keys and no signatures: the made-up details sit in this tab's storage.

// The real store is asynchronous, so these methods are too.
/* eslint-disable @typescript-eslint/require-await */

const claims = { full_name: "Meera Raman", date_of_birth: "1964-05-12" };

// The page reads the details out of the disclosures of an SD-JWT.
const credential = `scripted~${Object.entries(claims)
  .map(([name, value]) => btoa(JSON.stringify(["salt", name, value])))
  .join("~")}~`;

interface Profile {
  id: string;
  password: string;
  stopped: boolean;
  credentials: string[];
}

export class WalletStore {
  private key: string;
  private open?: string;

  constructor({ databaseName }: { databaseName: string }) {
    this.key = `svagrant-scripted-wallet-${databaseName}`;
  }

  private read(): Profile | undefined {
    try {
      const found = JSON.parse(
        sessionStorage.getItem(this.key) ?? "null",
      ) as Profile | null;
      return Array.isArray(found?.credentials) ? found : undefined;
    } catch {
      return undefined;
    }
  }

  private write(profile: Profile) {
    sessionStorage.setItem(this.key, JSON.stringify(profile));
  }

  private mine(id: string): Profile {
    const profile = this.read();
    if (this.open !== id || profile?.id !== id)
      throw new Error("Wallet locked");
    return profile;
  }

  async createProfile(id: string, password: string) {
    this.write({ id, password, stopped: false, credentials: [] });
  }

  async listProfiles() {
    const profile = this.read();
    return profile ? [profile.id] : [];
  }

  async unlock(id: string, password: string) {
    const profile = this.read();
    if (profile?.id !== id || profile.password !== password)
      throw new Error("Unable to unlock wallet");
    this.open = id;
  }

  lock() {
    this.open = undefined;
  }

  async close() {
    this.lock();
  }

  async listCredentials(id: string) {
    return this.mine(id).credentials;
  }

  async storeCredential(id: string, sdJwt: string) {
    const profile = this.mine(id);
    this.write({ ...profile, credentials: [...profile.credentials, sdJwt] });
  }

  async isSharingLocked(id: string) {
    return this.mine(id).stopped;
  }

  async lockSharing(id: string) {
    this.write({ ...this.mine(id), stopped: true });
  }

  async unlockSharing(id: string, password: string) {
    const profile = this.mine(id);
    if (profile.password !== password)
      throw new Error("Unable to unlock sharing");
    this.write({ ...profile, stopped: false });
  }
}

export const requestCredential = (store: WalletStore, profileId: string) =>
  store.storeCredential(profileId, credential);

export async function buildPresentation(
  store: WalletStore,
  profileId: string,
  request: { approvedClaims: string[]; audience: string; nonce: string },
) {
  if (await store.isSharingLocked(profileId)) throw new Error("Sharing locked");
  return JSON.stringify(request);
}

export async function sendPresentation(
  presentation: string,
  verifierId: string,
  trusted: Record<string, string>,
  challengeRef: string,
  fetchImpl: typeof fetch,
) {
  const response = await fetchImpl(trusted[verifierId], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ challenge_ref: challengeRef, presentation }),
  });
  const { result } = (await response.json()) as { result?: string };
  return { status: response.status, result };
}
