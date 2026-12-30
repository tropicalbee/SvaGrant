// The wallet service routes, and what only the wallet on this device can do:
// read the credential and present the approved details.
import {
  buildPresentation,
  requestCredential,
  sendPresentation,
  type WalletStore,
} from "@svagrant/wallet-core";

import { codeOf, list, LiveError, text } from "@/live/http";

import { ANSWER_LOST, requireMatch } from "./checks";
import { ISSUER, type Session } from "./session";

/** Another place than the person's own wallet to present from. */
export interface Holder {
  store: WalletStore;
  profileId: string;
}

export interface Consent {
  request_id: string;
  workflow_id: string;
  service_id: string;
  purpose: string;
  requested_claims: string[];
  verifier_challenge_ref: string;
  audience: string;
  status: string;
  expires_at: string;
}

export interface Claims {
  full_name?: string;
  date_of_birth?: string;
  age_over_18?: boolean;
}

// What each screen names. A request that asks for anything else is refused.
export const requests = {
  "demo-hospital": {
    purpose: "patient_registration",
    claims: "date_of_birth,full_name",
  },
  "demo-attendant": {
    purpose: "attendant_registration",
    claims: "age_over_18,full_name",
  },
} as const;

export type Verifier = keyof typeof requests;

/** The request the page shows, or an error. */
export function checkConsent(consent: Consent, service: Verifier): Consent {
  const expected = requests[service];
  requireMatch(consent, {
    service_id: service,
    audience: service,
    purpose: expected.purpose,
  });
  if ([...consent.requested_claims].sort().join() !== expected.claims)
    throw new LiveError("CLAIM_NOT_ALLOWED");
  return consent;
}

/** What the database of the expired ID is called, before its random end. */
export const EXPIRED_STORES = "svagrant-expired-";

// A tab closed in mid demonstration leaves its database. One still open in
// another tab is only removed once that tab closes it.
export async function dropLeftovers(factory?: IDBFactory) {
  try {
    for (const { name } of await factory!.databases())
      if (name?.startsWith(EXPIRED_STORES)) factory!.deleteDatabase(name);
  } catch {
    // Some browsers have no list of databases. The page goes on either way.
  }
}

// The held credential's disclosures: [salt, name, value] in base64url.
export function disclosed(sdJwt: string): Claims {
  const claims: Record<string, unknown> = {};
  for (const part of sdJwt.split("~").slice(1)) {
    if (!part || part.includes(".")) continue;
    const binary = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const [, name, value] = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))),
    ) as [string, string, unknown];
    if (["full_name", "date_of_birth", "age_over_18"].includes(name))
      claims[name] = value;
  }
  return claims;
}

export function walletClient(session: Session) {
  const post = (path: string, body: object = {}) =>
    session.wallet(path, { body });

  // Also lists one that was approved while its details have not arrived.
  const pending = async () =>
    list(await session.wallet("/v1/consents/pending"), "items") as Consent[];

  const decide = (
    requestId: string,
    decision: "APPROVED" | "REJECTED",
    claims: string[],
  ) =>
    post(`/v1/consents/${requestId}/decision`, {
      decision,
      approved_claims: claims,
    });

  // The gateway keeps no nonce, so an approval that is lost, or recorded
  // already (CONFLICT), asks for a new one, once.
  async function approve(requestId: string, claims: string[]) {
    try {
      return await decide(requestId, "APPROVED", claims);
    } catch (error) {
      if (
        !(error instanceof LiveError) ||
        ![...ANSWER_LOST, "CONFLICT"].includes(error.code)
      )
        throw error;
      try {
        return await post(`/v1/consents/${requestId}/challenge`);
      } catch {
        throw error;
      }
    }
  }

  return {
    pending,
    claims: () =>
      session.asPerson(async ({ store, profileId }) => {
        const [held] = await store!.listCredentials(profileId);
        return held ? disclosed(held) : {};
      }),
    sharingStopped: () =>
      session.asPerson(async ({ store, profileId }) =>
        store!.isSharingLocked(profileId),
      ),
    stopSharing: () =>
      session.asPerson(({ store, profileId }) => store!.lockSharing(profileId)),
    startSharing: (password: string) =>
      session.asPerson(async ({ store, profileId }) => {
        try {
          await store!.unlockSharing(profileId, password);
        } catch {
          // wallet-core gives one error for a wrong password and a broken
          // wallet: the server says which it was.
          await session.reauth(password);
          throw new LiveError("LOCAL_WALLET");
        }
      }),
    /** True when it had been approved: an earlier try may have gone out. */
    async refuse(requestId: string) {
      try {
        await decide(requestId, "REJECTED", []);
      } catch (error) {
        if (codeOf(error) !== "CONFLICT") throw error;
        // Approved before. Only while the server still lists it has nothing
        // arrived, so that there is nothing left to refuse.
        const unsent = (await pending()).some(
          (item) => item.request_id === requestId && item.status === "APPROVED",
        );
        if (!unsent) throw error;
        return true;
      }
      return false;
    },
    /**
     * A credential whose time has run out, for the demonstration. It gets a
     * database of its own, so that no visit can ever pick it up.
     */
    async expired<T>(work: (from: Holder) => Promise<T>): Promise<T> {
      const name = `${EXPIRED_STORES}${crypto.randomUUID()}`;
      const store = session.openStore(name);
      const profileId = "expired";
      try {
        await store.createProfile(profileId, name);
        await store.unlock(profileId, name);
        const offer = await session.wallet("/v1/credential-offers", {
          body: { expired: true },
          expect: 201,
        });
        await session.http.viaWallet("CREDENTIAL_FAILED", () =>
          requestCredential(store, profileId, {
            url: session.origin,
            identifier: ISSUER,
            preAuthorizedCode: text(offer, "pre_authorized_code"),
            fetch: session.http.guarded,
          }),
        );
        return await work({ store, profileId });
      } finally {
        store.lock();
        await store.close().catch(() => {});
        session.deleteStore(name);
      }
    },
    // Call only after the password check, for the request that is on screen.
    // `twice` sends the same copy again and gives back the second answer.
    async share(
      shown: Consent,
      service: Verifier,
      { from, twice }: { from?: Holder; twice?: boolean } = {},
    ): Promise<string | undefined> {
      checkConsent(shown, service);
      // Stopped sharing stops the approval too, not only the sending.
      const stopped = await session.asPerson(async ({ store, profileId }) =>
        store!.isSharingLocked(profileId),
      );
      if (stopped) throw new LiveError("SHARING_LOCKED");
      const claims = shown.requested_claims;
      const approved = await approve(shown.request_id, claims);
      if (approved.challenge_ref !== shown.verifier_challenge_ref)
        throw new LiveError("INVALID_RESPONSE");
      if (approved.audience !== service)
        throw new LiveError("REQUEST_MISMATCH");
      // Once the details may have left, no failure may claim nothing changed.
      const unclear = (error: unknown): never => {
        const code = codeOf(error);
        if ([...ANSWER_LOST, "SWITCHED", "GUEST_ENDED"].includes(code))
          throw error;
        throw new LiveError("PRESENTATION_FAILED");
      };
      // Kept in this function only, and only for the one copy of `twice`.
      let presentation = "";
      const sending = session.asPerson(({ store, profileId }) =>
        session.http.viaWallet("PRESENTATION_FAILED", async () => {
          presentation = await buildPresentation(
            from?.store ?? store!,
            from?.profileId ?? profileId,
            {
              approvedClaims: claims,
              audience: service,
              nonce: String(approved.nonce),
            },
          );
          return sendPresentation(
            presentation,
            service,
            {
              [service]: `${session.origin}/svc/${
                service === "demo-hospital" ? "hospital" : "attendant"
              }/verifications/presentations`,
            },
            shown.verifier_challenge_ref,
            session.http.guarded,
          );
        }),
      );
      const sent = await sending.catch(unclear);
      if (sent.status !== 200 || sent.result !== "VERIFIED")
        throw new LiveError("REJECTED");
      if (!twice) return;
      // wallet-core reads no refusal code, so the copy goes on the page's own
      // road: the same two fields to the same address.
      try {
        const again = await session.http.send(
          service === "demo-hospital" ? "hospital" : "attendant",
          "/verifications/presentations",
          {
            body: {
              challenge_ref: shown.verifier_challenge_ref,
              presentation,
            },
          },
        );
        return String(again.result);
      } catch (error) {
        if (codeOf(error) === "NONCE_REPLAY") return "NONCE_REPLAY";
        throw error;
      }
    },
  };
}
