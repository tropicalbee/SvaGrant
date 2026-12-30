// Who is signed in. Tokens stay inside this closure. Storage holds only the
// made-up practice people and which of them is using the page.
import { requestCredential, type WalletStore } from "@svagrant/wallet-core";

import {
  codeOf,
  createHttp,
  list,
  LiveError,
  text,
  type Options,
  type Service,
} from "@/live/http";

export type Persona = "meera" | "tara";
export interface PracticePerson {
  persona: Persona;
  profileId: string;
  password: string;
}
export interface Practice {
  expiresAt: string;
  people: PracticePerson[];
}

export interface Dependencies {
  fetch: typeof fetch;
  origin: string;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  openStore: (databaseName: string) => WalletStore;
  deleteStore?: (databaseName: string) => void;
  now?: () => number;
}

export const PRACTICE_KEY = "svagrant-practice";
export const WHO_KEY = "svagrant-who";
export const ISSUER = "https://issuer.synthetic.test";
export const names: Record<Persona, string> = {
  meera: "Meera",
  tara: "Tara",
};

// The server no longer knows this session: a practice copy can make a new one.
const SESSION_LOST = ["UNAUTHENTICATED", "SESSION_INVALID"];

interface Live {
  persona: Persona;
  profileId: string;
  token: string;
  csrf?: string;
  store?: WalletStore;
}

export function createSession(deps: Dependencies) {
  const http = createHttp(deps.fetch, deps.origin);
  const now = deps.now ?? Date.now;
  let live: Live | null = null;
  let opening: Promise<void> | null = null;
  // Changes whenever another person may be on screen. An answer that was asked
  // for under an earlier number is thrown away.
  let epoch = 0;
  let ended = false;
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());

  function practice(): Practice | null {
    try {
      const value = JSON.parse(
        deps.storage.getItem(PRACTICE_KEY) ?? "null",
      ) as Practice | null;
      const good =
        typeof value?.expiresAt === "string" &&
        Array.isArray(value.people) &&
        value.people.every(
          (person) =>
            (person.persona === "meera" || person.persona === "tara") &&
            typeof person.profileId === "string" &&
            typeof person.password === "string",
        );
      return good ? value : null;
    } catch {
      return null;
    }
  }

  const person = (persona: Persona) =>
    practice()?.people.find((item) => item.persona === persona);

  const expired = () => {
    const copy = practice();
    return ended || (copy !== null && Date.parse(copy.expiresAt) <= now());
  };

  function who(): Persona | null {
    const value = deps.storage.getItem(WHO_KEY);
    return value === "meera" || value === "tara" ? value : null;
  }

  async function startPractice() {
    await signOut();
    const answer = await http.send("wallet", "/v1/guests", {
      body: {},
      expect: 201,
    });
    const people = list(answer, "people").map((item): PracticePerson => {
      const persona = text(item, "persona");
      if (persona !== "meera" && persona !== "tara")
        throw new LiveError("INVALID_RESPONSE");
      return {
        persona,
        profileId: text(item, "profile_id"),
        password: text(item, "password"),
      };
    });
    const copy = { expiresAt: text(answer, "expires_at"), people };
    deps.storage.setItem(PRACTICE_KEY, JSON.stringify(copy));
    ended = false;
    changed();
  }

  // Drops everything this tab holds about the person. No request is sent.
  function drop() {
    epoch += 1;
    const old = live;
    live = null;
    opening = null;
    old?.store?.lock();
    changed();
    return old;
  }

  async function revoke(old: Partial<Live>) {
    const options = { method: "DELETE", expect: 204, keepalive: true } as const;
    const quietly = (request: Promise<unknown>) => request.catch(() => {});
    await Promise.all([
      old.csrf &&
        quietly(
          http.send("gateway", "/api/v1/citizen-sessions/current", {
            ...options,
            headers: { "X-CSRF-Token": old.csrf },
          }),
        ),
      old.token &&
        quietly(
          http.send("wallet", "/v1/sessions/current", {
            ...options,
            headers: { authorization: `Bearer ${old.token}` },
          }),
        ),
    ]);
  }

  async function signOut() {
    deps.storage.removeItem(WHO_KEY);
    const old = drop();
    if (!old) return;
    await revoke(old);
    await old.store?.close().catch(() => {});
  }

  async function openGateway(next: Live) {
    const assertion = await http.send("wallet", "/v1/gateway-assertions", {
      body: {},
      headers: { authorization: `Bearer ${next.token}` },
    });
    const session = await http.send("gateway", "/api/v1/citizen-sessions", {
      body: { assertion: text(assertion, "assertion") },
      expect: 201,
    });
    next.csrf = text(session, "csrf_token");
  }

  const passwordCheck = (next: Live, password: string) =>
    http.send("wallet", "/v1/sessions/reauth", {
      body: { password },
      headers: { authorization: `Bearer ${next.token}` },
      expect: 204,
    });

  async function open(persona: Persona, password: string, mine: number) {
    const profileId = person(persona)?.profileId ?? persona;
    const current = () => {
      if (mine !== epoch) throw new LiveError("SWITCHED");
    };
    const session = await http.send("wallet", "/v1/sessions", {
      body: { profileId, password },
      expect: 201,
    });
    const next: Live = { persona, profileId, token: text(session, "token") };
    let named = false;
    try {
      await passwordCheck(next, password);
      current();
      // Other tabs hear of it before the gateway's cookie changes, and drop
      // what they show.
      named = who() !== persona;
      deps.storage.setItem(WHO_KEY, persona);
      await openGateway(next);
      const jwks = await http.send("issuer", "/.well-known/jwks.json");
      current();
      // A new setup has a new issuer key. One database for each account, so
      // that old practice copies never fill the wallet's five places.
      const store = deps.openStore(
        `svagrant-wallet-${text(list(jwks, "keys")[0], "kid")}-${profileId}`,
      );
      next.store = store;
      try {
        if (!(await store.listProfiles()).includes(profileId))
          await store.createProfile(profileId, password);
        current();
        await store.unlock(profileId, password);
      } catch (error) {
        if (codeOf(error) === "SWITCHED") throw error;
        throw new LiveError("LOCAL_WALLET");
      }
      if ((await store.listCredentials(profileId)).length === 0) {
        const offer = await http.send("wallet", "/v1/credential-offers", {
          body: {},
          headers: { authorization: `Bearer ${next.token}` },
          expect: 201,
        });
        await http.viaWallet("CREDENTIAL_FAILED", () =>
          requestCredential(store, profileId, {
            url: deps.origin,
            identifier: ISSUER,
            preAuthorizedCode: text(offer, "pre_authorized_code"),
            fetch: http.guarded,
          }),
        );
      }
      current();
      live = next;
    } catch (error) {
      next.store?.lock();
      // Nobody is left named who did not get in; a later sign-in stays.
      if (named && mine === epoch) deps.storage.removeItem(WHO_KEY);
      await revoke(next);
      throw error;
    }
  }

  function failed(error: unknown) {
    if (codeOf(error) !== "GUEST_ENDED") return;
    ended = true;
    drop();
  }

  async function signIn(persona: Persona, password: string) {
    if (live) await signOut();
    const mine = (epoch += 1);
    const attempt = open(persona, password, mine);
    opening = attempt;
    try {
      await attempt;
      changed();
    } catch (error) {
      failed(error);
      throw error;
    } finally {
      if (opening === attempt) opening = null;
    }
  }

  // After a reload a practice copy signs itself in again. A real account does
  // not: its password is never kept.
  async function ready(): Promise<Live> {
    if (opening) await opening;
    if (live) return live;
    if (expired()) throw new LiveError("GUEST_ENDED");
    const persona = who();
    const copy = persona ? person(persona) : undefined;
    if (!copy) throw new LiveError("SIGNED_OUT");
    await signIn(copy.persona, copy.password);
    if (!live) throw new LiveError("SWITCHED");
    return live;
  }

  // Runs one request as the signed-in person.
  async function asPerson<T>(
    work: (current: Live) => Promise<T>,
    again = true,
  ): Promise<T> {
    const current = await ready();
    const mine = epoch;
    try {
      const value = await work(current);
      if (mine !== epoch) throw new LiveError("SWITCHED");
      return value;
    } catch (error) {
      if (mine !== epoch) throw new LiveError("SWITCHED");
      failed(error);
      if (!again || !SESSION_LOST.includes(codeOf(error))) throw error;
      if (!person(current.persona)) throw error;
      drop();
      return asPerson(work, false);
    }
  }

  const gateway = (path: string, body?: unknown, expect = 200) =>
    asPerson((current) =>
      http.send("gateway", path, {
        body,
        expect,
        headers: current.csrf ? { "X-CSRF-Token": current.csrf } : {},
      }),
    );

  const wallet = (path: string, options: Options = {}) =>
    asPerson((current) =>
      http.send("wallet", path, {
        ...options,
        headers: { authorization: `Bearer ${current.token}` },
      }),
    );

  // For the calls that carry their own token: hospital input and runner.
  async function withToken(
    service: Service,
    path: string,
    token: string,
    options: Options = {},
  ) {
    const mine = epoch;
    const value = await http.send(service, path, {
      ...options,
      headers: { authorization: `Bearer ${token}` },
    });
    if (mine !== epoch) throw new LiveError("SWITCHED");
    return value;
  }

  return {
    http,
    origin: deps.origin,
    openStore: deps.openStore,
    /** Only for a database made for one demonstration. */
    deleteStore: (name: string) => deps.deleteStore?.(name),
    now,
    practice,
    who,
    expired,
    startPractice,
    signIn,
    signOut,
    // Another tab changed who uses this browser.
    follow: () => void drop(),
    /** The practice password of the signed-in person; never a real one. */
    practicePassword: (persona = who()) =>
      persona ? person(persona)?.password : undefined,
    reauth: (password: string) =>
      asPerson(async (current) => {
        await passwordCheck(current, password);
        await openGateway(current);
      }),
    gateway,
    wallet,
    withToken,
    asPerson,
    ready,
    epoch: () => epoch,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type Session = ReturnType<typeof createSession>;
