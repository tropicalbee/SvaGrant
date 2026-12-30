import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { ES256, generateSalt, hasher } from "@owf/crypto";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from "jose";

import { loadProfiles } from "./profiles.js";
import type { StatusStore } from "./status.js";
import { SingleUseStore, sha256 } from "./preauth.js";

interface IssuanceOptions {
  issuer: string;
  credentialTtlSeconds: number;
  clock: () => Date;
  profilesFile?: string;
  statusStore: StatusStore;
  offerSecret?: string;
}

interface IssuanceRequest {
  proof: { proof_type: "jwt"; jwt: string };
}

interface Offered {
  profileId: string;
  // Opaque per account; only replaces that account's earlier code or token.
  holderRef: string;
  expired: boolean;
}

interface AccessGrant extends Offered {
  nonceSha256: string;
}

// Disclosure digests follow RFC 9901 rather than the formula at
// https://docs.uidai.gov.in/readme/verifiable-credential-specifications/aadhaar-sd-jwt-specifications
const claims = [
  "identity_number",
  "full_name",
  "date_of_birth",
  "residential_address",
  "gender",
  "residency_region",
  "age_over_18",
] as const;
const errorSchema = {
  type: "object",
  additionalProperties: false,
  required: ["error"],
  properties: { error: { type: "string" } },
};

function isAdult(dateOfBirth: string, currentDate: Date): boolean {
  const year = Number(dateOfBirth.slice(0, 4));
  const birthday = `${year + 18}${dateOfBirth.slice(4)}`;
  return currentDate.toISOString().slice(0, 10) >= birthday;
}

async function verifyProof(
  token: string,
  grant: AccessGrant,
  issuer: string,
  now: Date,
): Promise<JWK> {
  const header = decodeProtectedHeader(token);
  const jwk = header.jwk;
  if (
    header.typ !== "openid4vci-proof+jwt" ||
    header.alg !== "ES256" ||
    !jwk ||
    Object.hasOwn(jwk, "d") ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(jwk.x) ||
    !/^[A-Za-z0-9_-]{43}$/.test(jwk.y)
  )
    throw new Error("Invalid proof");
  const holderKey = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
  const { payload } = await jwtVerify(
    token,
    await importJWK(holderKey, "ES256"),
    {
      algorithms: ["ES256"],
      requiredClaims: ["aud", "nonce", "iat"],
      audience: issuer,
      currentDate: now,
    },
  );
  if (
    payload.aud !== issuer ||
    typeof payload.nonce !== "string" ||
    sha256(payload.nonce) !== grant.nonceSha256 ||
    typeof payload.iat !== "number" ||
    !Number.isInteger(payload.iat) ||
    Math.abs(now.getTime() / 1000 - payload.iat) > 60
  )
    throw new Error("Invalid proof");
  return holderKey;
}

export async function registerIssuance(
  app: FastifyInstance,
  privateJwk: JWK,
  options: IssuanceOptions,
): Promise<void> {
  if (
    !options.issuer ||
    !Number.isSafeInteger(options.credentialTtlSeconds) ||
    options.credentialTtlSeconds <= 0
  )
    throw new Error("Invalid issuer configuration");
  const profiles = await loadProfiles(options.profilesFile);
  const codes = new SingleUseStore<Offered>();
  const tokens = new SingleUseStore<AccessGrant>();
  const requestCodes = new WeakMap<FastifyRequest, Offered>();
  const grants = new WeakMap<FastifyRequest, AccessGrant>();
  const expectedSecret =
    options.offerSecret === undefined
      ? undefined
      : Buffer.from(sha256(options.offerSecret), "hex");
  const noQuery = {
    type: "object",
    additionalProperties: false,
    properties: {},
  };
  const errors = {
    400: errorSchema,
    401: errorSchema,
    404: errorSchema,
    413: errorSchema,
    415: errorSchema,
    429: errorSchema,
    500: errorSchema,
  };
  app.post<{
    Body: { profile_id: string; holder_ref: string; expired?: true };
  }>(
    "/offers",
    {
      config: { rateLimit: false },
      bodyLimit: 256,
      onRequest: (request, reply, done) => {
        const header = request.headers.authorization ?? "";
        const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
        if (
          !expectedSecret ||
          !timingSafeEqual(
            Buffer.from(sha256(presented), "hex"),
            expectedSecret,
          )
        ) {
          void reply.code(401).send({ error: "unauthorized" });
          return;
        }
        done();
      },
      schema: {
        querystring: noQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["profile_id", "holder_ref"],
          properties: {
            profile_id: { type: "string", minLength: 1 },
            holder_ref: { type: "string", pattern: "^[0-9a-f]{64}$" },
            // For the demonstration of a credential whose time has run out.
            expired: { const: true },
          },
        },
        response: {
          ...errors,
          201: {
            type: "object",
            additionalProperties: false,
            required: ["pre_authorized_code", "expires_in"],
            properties: {
              pre_authorized_code: { type: "string" },
              expires_in: { const: 300 },
            },
          },
        },
      },
    },
    (request, reply) => {
      const profileId = request.body.profile_id;
      if (!Object.hasOwn(profiles, profileId))
        return reply.code(404).send({ error: "Unknown profile" });
      const code = codes.put(
        {
          profileId,
          holderRef: request.body.holder_ref,
          expired: request.body.expired === true,
        },
        options.clock(),
      );
      if (!code) return reply.code(429).send({ error: "too_many_requests" });
      return reply
        .code(201)
        .send({ pre_authorized_code: code, expires_in: 300 });
    },
  );
  app.post<{ Body: { grant_type: string; "pre-authorized_code": string } }>(
    "/token",
    {
      bodyLimit: 512,
      preValidation: (request, _reply, done) => {
        const body: unknown = request.body;
        if (
          body &&
          typeof body === "object" &&
          "pre-authorized_code" in body &&
          typeof body["pre-authorized_code"] === "string"
        ) {
          const code = codes.take(body["pre-authorized_code"], options.clock());
          if (code) requestCodes.set(request, code);
        }
        done();
      },
      schema: {
        querystring: noQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["grant_type", "pre-authorized_code"],
          properties: {
            grant_type: { type: "string" },
            "pre-authorized_code": { type: "string" },
          },
        },
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: [
              "access_token",
              "token_type",
              "expires_in",
              "c_nonce",
              "c_nonce_expires_in",
            ],
            properties: {
              access_token: { type: "string" },
              token_type: { const: "Bearer" },
              expires_in: { const: 300 },
              c_nonce: { type: "string" },
              c_nonce_expires_in: { const: 300 },
            },
          },
        },
      },
    },
    (request, reply) => {
      const code = requestCodes.get(request);
      if (
        !code ||
        request.body.grant_type !==
          "urn:ietf:params:oauth:grant-type:pre-authorized_code"
      )
        return reply.code(400).send({ error: "invalid_grant" });
      const nonce = randomBytes(32).toString("base64url");
      const accessToken = tokens.put(
        {
          ...code,
          nonceSha256: sha256(nonce),
        },
        options.clock(),
      );
      if (!accessToken)
        return reply.code(429).send({ error: "too_many_requests" });
      return {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 300,
        c_nonce: nonce,
        c_nonce_expires_in: 300,
      };
    },
  );
  const sdjwt = new SdJwtVcInstance({
    hasher,
    saltGenerator: generateSalt,
    signer: await ES256.getSigner(privateJwk),
    signAlg: "ES256",
  });
  app.post<{ Body: IssuanceRequest }>(
    "/credentials",
    {
      bodyLimit: 4096,
      onRequest: (request, reply, done) => {
        const header = request.headers.authorization ?? "";
        const grant = tokens.take(
          header.startsWith("Bearer ") ? header.slice(7) : "",
          options.clock(),
        );
        if (!grant) {
          void reply.code(401).send({ error: "invalid_token" });
          return;
        }
        grants.set(request, grant);
        done();
      },
      schema: {
        querystring: noQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["proof"],
          properties: {
            proof: {
              type: "object",
              additionalProperties: false,
              required: ["proof_type", "jwt"],
              properties: {
                proof_type: { const: "jwt" },
                jwt: { type: "string", minLength: 1 },
              },
            },
          },
        },
        response: {
          ...errors,
          200: {
            type: "object",
            additionalProperties: false,
            required: ["credential"],
            properties: { credential: { type: "string" } },
          },
        },
      },
    },
    async (request, reply) => {
      const grant = grants.get(request)!;
      const currentDate = options.clock();
      let holderKey: JWK;
      try {
        holderKey = await verifyProof(
          request.body.proof.jwt,
          grant,
          options.issuer,
          currentDate,
        );
      } catch {
        return reply.code(400).send({ error: "invalid_proof" });
      }
      const profile = profiles[grant.profileId]!;
      // An expired one was issued as usual and ran out a day ago.
      const age = grant.expired
        ? options.credentialTtlSeconds + 24 * 60 * 60
        : 0;
      const iat = Math.floor(currentDate.getTime() / 1000) - age;
      const statusIndex = options.statusStore.allocate();
      const credential = await sdjwt.issue(
        {
          iss: options.issuer,
          id: randomUUID(),
          status: {
            status_list: {
              idx: statusIndex,
              uri: `${options.issuer}/status-lists/1`,
            },
          },
          vct: "demo.identity.v1",
          iat,
          exp: iat + options.credentialTtlSeconds,
          cnf: { jwk: holderKey },
          identity_number: profile.identity_number,
          full_name: profile.full_name,
          date_of_birth: profile.date_of_birth,
          residential_address: profile.residential_address,
          gender: profile.gender,
          residency_region: profile.residency_region,
          age_over_18: isAdult(profile.date_of_birth, currentDate),
        },
        { _sd: [...claims] },
        { header: { kid: privateJwk.kid } },
      );
      return { credential };
    },
  );
}
