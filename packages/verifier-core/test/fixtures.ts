import { mkdir, mkdtemp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { ES256, generateSalt, hasher } from "@owf/crypto";
import {
  KbJwt,
  SdJwtInstance,
  uint8ArrayToBase64Url,
  type KbJwtPayload,
} from "@sd-jwt/core";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import { deflateSync } from "node:zlib";

import {
  SignJWT,
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  type JWK,
} from "jose";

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
  issuerSigner?: (data: string) => Promise<string>;
  statusList: { uri: string; token: string };
}

export const statusUri = `${issuerId}/status-lists/1`;

export async function mintStatusList(
  signer: (data: string) => Promise<string>,
  kid: string | undefined,
  options: {
    entries?: number[];
    sub?: string;
    typ?: string;
    alg?: string;
    bits?: number;
    iat?: number;
    exp?: number;
    lst?: string;
  } = {},
): Promise<string> {
  const entries = options.entries ?? [0];
  const bytes = Buffer.alloc(Math.max(1, Math.ceil(entries.length / 4)));
  entries.forEach((value, index) => {
    bytes[(index * 2) >> 3]! |= value << ((index * 2) & 7);
  });
  const encode = (part: unknown) =>
    Buffer.from(JSON.stringify(part)).toString("base64url");
  const unsigned = [
    {
      alg: options.alg ?? "ES256",
      typ: options.typ ?? "statuslist+jwt",
      ...(kid ? { kid } : {}),
    },
    {
      sub: options.sub ?? statusUri,
      iat: options.iat ?? nowSeconds,
      exp: options.exp ?? nowSeconds + 300,
      ttl: 300,
      status_list: {
        bits: options.bits ?? 2,
        lst: options.lst ?? deflateSync(bytes).toString("base64url"),
      },
    },
  ]
    .map(encode)
    .join(".");
  return `${unsigned}.${await signer(unsigned)}`;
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
    statusList: fixture.statusList,
    now,
  };
}

export async function issuedFixture(clock = now): Promise<CredentialFixture> {
  const offerSecret = "ISS-AUTH-verifier-offer-" + "x".repeat(32);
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
    offerSecret,
    profilesFile: fileURLToPath(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
    ),
    clock: () => clock,
    logStream,
  });
  apps.push(app);
  const holder = await ES256.generateKeyPair();
  const offer = await app.inject({
    method: "POST",
    url: "/offers",
    headers: { authorization: `Bearer ${offerSecret}` },
    payload: { profile_id: "meera", holder_ref: "a".repeat(64) },
  });
  if (offer.statusCode !== 201)
    throw new Error("Synthetic issuance fixture failed");
  const token = await app.inject({
    method: "POST",
    url: "/token",
    payload: {
      grant_type: "urn:ietf:params:oauth:grant-type:pre-authorized_code",
      "pre-authorized_code": offer.json<{ pre_authorized_code: string }>()
        .pre_authorized_code,
    },
  });
  if (token.statusCode !== 200)
    throw new Error("Synthetic issuance fixture failed");
  const grant = token.json<{ access_token: string; c_nonce: string }>();
  const proof = await new SignJWT({
    aud: issuerId,
    nonce: grant.c_nonce,
    iat: Math.floor(clock.getTime() / 1000),
  })
    .setProtectedHeader({
      typ: "openid4vci-proof+jwt",
      alg: "ES256",
      jwk: holder.publicKey,
    })
    .sign(await importJWK(holder.privateKey, "ES256"));
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: { authorization: `Bearer ${grant.access_token}` },
    payload: { proof: { proof_type: "jwt", jwt: proof } },
  });
  if (response.statusCode !== 200)
    throw new Error("Synthetic issuance fixture failed");
  const jwks = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  const list = await app.inject({ method: "GET", url: "/status-lists/1" });
  return {
    credential: response.json<{ credential: string }>().credential,
    holder,
    key: jwks.json<{ keys: JWK[] }>().keys[0]!,
    issuer: issuerId,
    statusList: { uri: statusUri, token: list.body },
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
    protectedClaim?: "nbf" | "status" | "id" | "iat";
  } = {},
): Promise<CredentialFixture> {
  const signing = await ES256.generateKeyPair();
  const key: JWK = { ...signing.publicKey, kid: `dev-${crypto.randomUUID()}` };
  const holder = await ES256.generateKeyPair();
  const signer = await ES256.getSigner(signing.privateKey);
  const configuration = {
    hasher,
    saltGenerator: generateSalt,
    signer,
    signAlg: options.signAlg ?? "ES256",
  };
  const instance = new SdJwtInstance(configuration);
  const credential = await instance.issue(
    {
      iss: issuerId,
      id: crypto.randomUUID(),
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
      status: {
        status_list: {
          idx: 0,
          uri: options.status
            ? "https://unreviewed.invalid/status"
            : `${issuerId}/status-lists/1`,
        },
      },
      ...(options.protectedClaim === "nbf" ? { nbf: nowSeconds - 1 } : {}),
      full_name: fullName,
      age_over_18: true,
    },
    {
      _sd: [
        "full_name",
        "age_over_18",
        ...(options.protectedClaim ? [options.protectedClaim] : []),
      ],
    },
    {
      header: {
        typ: "dc+sd-jwt",
        kid: key.kid,
        ...(options.embedKey ? { jwk: key } : {}),
      },
    },
  );
  return {
    credential,
    holder,
    key: options.privateRegistryKey ? { ...key, d: signing.privateKey.d } : key,
    issuer: issuerId,
    issuerSigner: signer,
    statusList: {
      uri: statusUri,
      token: await mintStatusList(signer, key.kid),
    },
  };
}

export async function profilePresentation(options: {
  header?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  removeHeader?: string;
  removePayload?: string;
  nonFiniteClaim?: "iat" | "exp";
}): Promise<{ fixture: CredentialFixture; presentation: string }> {
  const fixture = await mintedFixture();
  const parts = (await basePresentation(fixture)).split("~");
  const header: Record<string, unknown> = {
    ...decodeProtectedHeader(parts[0]!),
    ...options.header,
  };
  const payload: Record<string, unknown> = {
    ...decodeJwt(parts[0]!),
    ...options.payload,
  };
  if (options.removeHeader) delete header[options.removeHeader];
  if (options.removePayload) delete payload[options.removePayload];
  if (options.nonFiniteClaim) payload[options.nonFiniteClaim] = null;
  const unsigned = [header, payload]
    .map((part, index) => {
      const json = JSON.stringify(part);
      const encoded =
        index === 1 && options.nonFiniteClaim
          ? json.replace(
              `"${options.nonFiniteClaim}":null`,
              `"${options.nonFiniteClaim}":1e999`,
            )
          : json;
      return Buffer.from(encoded).toString("base64url");
    })
    .join(".");
  if (!fixture.issuerSigner) throw new Error("Signing fixture required");
  parts[0] = `${unsigned}.${await fixture.issuerSigner(unsigned)}`;
  return {
    fixture,
    presentation: await bind(parts.join("~"), fixture.holder.privateKey),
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
