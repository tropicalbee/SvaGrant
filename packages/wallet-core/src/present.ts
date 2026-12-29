import { hasher } from "@owf/crypto";
import { Jwt, uint8ArrayToBase64Url } from "@sd-jwt/core";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";

import type { WalletStore } from "./index.js";
import {
  presentationEndpoint,
  type RequestTrust,
  type VerifiedRequest,
} from "./request.js";

function endpoint(value: string): string {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Invalid destination");
  return url.toString();
}

export class SharingLockedError extends Error {
  readonly code = "SHARING_LOCKED";

  constructor() {
    super("Sharing locked");
    this.name = "SharingLockedError";
  }
}

export async function requestCredential(
  store: WalletStore,
  profileId: string,
  issuer: {
    url: string;
    identifier: string;
    preAuthorizedCode: string;
    fetch?: typeof fetch;
  },
): Promise<void> {
  return store.withUnlockedProfile(
    profileId,
    async (publicJwk, ensureCurrent) => {
      try {
        const base = endpoint(issuer.url);
        const identifier = issuer.identifier;
        const fetchImpl = issuer.fetch ?? fetch;
        const url = endpoint(new URL("/credentials", base).toString());
        const tokenUrl = endpoint(new URL("/token", base).toString());
        const tokenResponse = await fetchImpl(tokenUrl, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            grant_type: "urn:ietf:params:oauth:grant-type:pre-authorized_code",
            "pre-authorized_code": issuer.preAuthorizedCode,
          }),
        });
        ensureCurrent();
        if (tokenResponse.status !== 200 || tokenResponse.redirected)
          throw new Error("Issuance refused");
        const grant = (await tokenResponse.json()) as {
          access_token?: unknown;
          c_nonce?: unknown;
          token_type?: unknown;
        };
        ensureCurrent();
        if (
          typeof identifier !== "string" ||
          !identifier ||
          typeof grant.access_token !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(grant.access_token) ||
          typeof grant.c_nonce !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(grant.c_nonce) ||
          grant.token_type !== "Bearer"
        )
          throw new Error("Invalid token response");
        const proof = await new Jwt({
          header: { typ: "openid4vci-proof+jwt", alg: "ES256", jwk: publicJwk },
          payload: {
            aud: identifier,
            nonce: grant.c_nonce,
            iat: Math.floor(Date.now() / 1000),
          },
        }).sign(async (data) => {
          const signature = await store.sign(
            profileId,
            new TextEncoder().encode(data),
          );
          ensureCurrent();
          return uint8ArrayToBase64Url(new Uint8Array(signature));
        });
        ensureCurrent();
        const response = await fetchImpl(url, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${grant.access_token}`,
          },
          body: JSON.stringify({ proof: { proof_type: "jwt", jwt: proof } }),
        });
        ensureCurrent();
        if (!response.ok || response.redirected)
          throw new Error("Issuance refused");
        const body = (await response.json()) as { credential?: unknown };
        ensureCurrent();
        if (typeof body.credential !== "string" || !body.credential)
          throw new Error("Invalid issuance response");
        await store.storeCredential(profileId, body.credential);
        ensureCurrent();
      } catch {
        throw new Error("Unable to request credential");
      }
    },
  );
}

export async function buildPresentation(
  store: WalletStore,
  profileId: string,
  request: { approvedClaims: string[]; audience: string; nonce: string },
): Promise<string> {
  // Copied before the first wait, so the caller cannot widen what was approved.
  const audience = request?.audience;
  const nonce = request?.nonce;
  const approvedClaims = Array.isArray(request?.approvedClaims)
    ? [...request.approvedClaims]
    : [];
  return store.withUnlockedProfile(
    profileId,
    async (_publicJwk, ensureCurrent) => {
      // First, and outside the try below: the caller must see SHARING_LOCKED.
      if (await store.isSharingLocked(profileId))
        throw new SharingLockedError();
      try {
        if (
          !approvedClaims.length ||
          approvedClaims.some(
            (claim) => typeof claim !== "string" || !claim.trim(),
          ) ||
          new Set(approvedClaims).size !== approvedClaims.length ||
          typeof audience !== "string" ||
          !audience.trim() ||
          typeof nonce !== "string" ||
          !nonce.trim()
        )
          throw new Error("Invalid presentation request");
        const instance = new SdJwtVcInstance({
          hasher,
          kbSignAlg: "ES256",
          kbSigner: async (data) =>
            uint8ArrayToBase64Url(
              new Uint8Array(
                await store.sign(profileId, new TextEncoder().encode(data)),
              ),
            ),
        });
        const credentials = await store.listCredentials(profileId);
        for (const credential of credentials) {
          const available = await instance.presentableKeys(credential);
          ensureCurrent();
          if (!approvedClaims.every((claim) => available.includes(claim)))
            continue;
          const frame = Object.fromEntries(
            approvedClaims.map((claim) => [claim, true]),
          );
          const presentation = await instance.present(credential, frame, {
            kb: {
              payload: {
                aud: audience,
                nonce,
                iat: Math.floor(Date.now() / 1000),
              },
            },
          });
          ensureCurrent();
          return presentation;
        }
        throw new Error("No matching credential");
      } catch {
        throw new Error("Unable to build presentation");
      }
    },
  );
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PresentationReply = { status: number; result: "VERIFIED" | "REJECTED" };

async function postPresentation(
  url: string,
  body: { challenge_ref: string; presentation: string; state?: string },
  fetchImpl: typeof fetch,
): Promise<PresentationReply> {
  if (
    typeof body.presentation !== "string" ||
    !body.presentation ||
    typeof body.challenge_ref !== "string" ||
    !uuid.test(body.challenge_ref)
  )
    throw new Error("Invalid presentation destination");
  const response = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.redirected || (response.status >= 300 && response.status < 400))
    throw new Error("Redirect refused");
  const reply: unknown = await response.json();
  const result =
    reply !== null && typeof reply === "object" && !Array.isArray(reply)
      ? (reply as { result?: unknown }).result
      : undefined;
  if (result !== "VERIFIED" && result !== "REJECTED")
    throw new Error("Invalid verifier reply");
  return { status: response.status, result };
}

export async function sendPresentation(
  presentation: string,
  verifierId: string,
  trusted: Readonly<Record<string, string>>,
  challengeRef: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PresentationReply> {
  try {
    if (!Object.hasOwn(trusted, verifierId))
      throw new Error("Invalid presentation destination");
    const url = endpoint(trusted[verifierId]!);
    return await postPresentation(
      url,
      { challenge_ref: challengeRef, presentation },
      fetchImpl,
    );
  } catch {
    throw new Error("Unable to send presentation");
  }
}

export async function sendVerifiedPresentation(
  presentation: string,
  verified: VerifiedRequest,
  trusted: RequestTrust,
  challengeRef: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PresentationReply> {
  try {
    if (
      !Object.hasOwn(trusted, verified.clientId) ||
      typeof verified.state !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(verified.state)
    )
      throw new Error("Invalid presentation destination");
    const url = presentationEndpoint(
      verified.responseUri,
      trusted[verified.clientId]!.responseOrigin,
    );
    return await postPresentation(
      url,
      { challenge_ref: challengeRef, presentation, state: verified.state },
      fetchImpl,
    );
  } catch {
    throw new Error("Unable to send presentation");
  }
}
