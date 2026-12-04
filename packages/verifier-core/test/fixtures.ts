import { mkdir, mkdtemp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { ES256, generateSalt, hasher } from "@owf/crypto";
import { KbJwt, uint8ArrayToBase64Url, type KbJwtPayload } from "@sd-jwt/core";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import type { JWK } from "jose";

import { buildIssuerApp } from "../../../services/synthetic-issuer/src/app.js";
import type { ExpectedPresentation } from "../src/index.js";

export const now = new Date("2026-12-04T00:00:00Z");
export const nowSeconds = Math.floor(now.getTime() / 1000);
export const audience = "urn:svagrant:hospital";
export const nonce = crypto.randomUUID();
export const issuerId = "https://issuer.synthetic.test";
export const requiredClaims = ["full_name", "age_over_18"];
export const fullName = "Meera Demo TEST_PRIVATE_NAME_7F2A";
const apps: Awaited<ReturnType<typeof buildIssuerApp>>[] = [];
type Holder = Awaited<ReturnType<typeof ES256.generateKeyPair>>;
export interface CredentialFixture {
  credential: string;
  holder: Holder;
  key: JWK;
  issuer: string;
}

export function publicKey(key: JWK): JWK {
  return { kty: key.kty, crv: key.crv, x: key.x, y: key.y };
}

export function expected(fixture: CredentialFixture): ExpectedPresentation {
  return {
    audience,
    nonce,
    requiredClaims: [...requiredClaims],
    trustedIssuers: { [fixture.issuer]: [fixture.key] },
    now,
  };
}

export async function issuedFixture(clock = now): Promise<CredentialFixture> {
  const scratch = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../.scratch",
  );
  await mkdir(scratch, { recursive: true });
  const logStream = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const app = await buildIssuerApp({
    keyDirectory: await mkdtemp(join(scratch, "P1-VERIFIER-CORE-")),
    issuer: issuerId,
    profilesFile: fileURLToPath(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
    ),
    clock: () => clock,
    logStream,
  });
  apps.push(app);
  const holder = await ES256.generateKeyPair();
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    payload: { profile_id: "meera", holder_jwk: holder.publicKey },
  });
  if (response.statusCode !== 200)
    throw new Error("Synthetic issuance fixture failed");
  const jwks = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  return {
    credential: response.json<{ credential: string }>().credential,
    holder,
    key: jwks.json<{ keys: JWK[] }>().keys[0]!,
    issuer: issuerId,
  };
}

export async function mintedFixture(
  options: {
    exp?: number | null;
    signAlg?: string;
    status?: boolean;
    binding?: "private" | "metadata";
    vct?: string;
    embedKey?: boolean;
    privateRegistryKey?: boolean;
  } = {},
): Promise<CredentialFixture> {
  const signing = await ES256.generateKeyPair();
  const key: JWK = { ...signing.publicKey, kid: `dev-${crypto.randomUUID()}` };
  const holder = await ES256.generateKeyPair();
  const instance = new SdJwtVcInstance({
    hasher,
    saltGenerator: generateSalt,
    signer: await ES256.getSigner(signing.privateKey),
    signAlg: options.signAlg ?? "ES256",
  });
  const credential = await instance.issue(
    {
      iss: issuerId,
      iat: nowSeconds,
      vct: options.vct ?? "demo.identity.v1",
      cnf: {
        jwk:
          options.binding === "private"
            ? holder.privateKey
            : options.binding === "metadata"
              ? {
                  ...publicKey(holder.publicKey),
                  kid: "TEST_PRIVATE_HOLDER_METADATA",
                }
              : publicKey(holder.publicKey),
      },
      ...(options.exp === null
        ? {}
        : { exp: options.exp ?? nowSeconds + 3600 }),
      ...(options.status
        ? {
            status: {
              status_list: { idx: 0, uri: "https://unreviewed.invalid/status" },
            },
          }
        : {}),
      full_name: fullName,
      age_over_18: true,
    },
    { _sd: ["full_name", "age_over_18"] },
    { header: { kid: key.kid, ...(options.embedKey ? { jwk: key } : {}) } },
  );
  return {
    credential,
    holder,
    key: options.privateRegistryKey ? { ...key, d: signing.privateKey.d } : key,
    issuer: issuerId,
  };
}

export async function basePresentation(
  fixture: CredentialFixture,
  claims = requiredClaims,
): Promise<string> {
  return new SdJwtVcInstance({ hasher }).present(
    fixture.credential,
    Object.fromEntries(claims.map((claim) => [claim, true])),
  );
}

export async function bind(
  base: string,
  privateKey: JsonWebKey,
  overrides: Partial<KbJwtPayload> = {},
  algorithm = "ES256",
): Promise<string> {
  const kb = new KbJwt({
    header: { typ: "kb+jwt", alg: algorithm },
    payload: {
      iat: nowSeconds,
      aud: audience,
      nonce,
      sd_hash: uint8ArrayToBase64Url(hasher(base, "sha-256")),
      ...overrides,
    },
  });
  return base + (await kb.sign(await ES256.getSigner(privateKey)));
}

export async function closeFixtures(): Promise<void> {
  for (const app of apps.splice(0)) await app.close();
}
