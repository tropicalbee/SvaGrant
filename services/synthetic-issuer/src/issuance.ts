import { randomUUID } from "node:crypto";

import { ES256, generateSalt, hasher } from "@owf/crypto";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import type { FastifyInstance } from "fastify";
import type { JWK } from "jose";

import { loadProfiles } from "./profiles.js";
import type { StatusStore } from "./status.js";

interface IssuanceOptions {
  issuer: string;
  credentialTtlSeconds: number;
  clock: () => Date;
  profilesFile?: string;
  statusStore: StatusStore;
}

interface IssuanceRequest {
  profile_id: string;
  holder_jwk: JWK;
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
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["profile_id", "holder_jwk"],
          properties: {
            profile_id: { type: "string", minLength: 1 },
            holder_jwk: {
              type: "object",
              additionalProperties: false,
              required: ["kty", "crv", "x", "y"],
              properties: {
                kty: { type: "string", const: "EC" },
                crv: { type: "string", const: "P-256" },
                x: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
                y: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
                alg: { type: "string", const: "ES256" },
                use: { type: "string", const: "sig" },
                kid: { type: "string" },
                ext: { type: "boolean" },
                key_ops: {
                  type: "array",
                  items: { type: "string", const: "verify" },
                },
              },
            },
          },
        },
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            required: ["credential"],
            properties: { credential: { type: "string" } },
          },
          400: errorSchema,
          404: errorSchema,
          413: errorSchema,
          415: errorSchema,
          500: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const { profile_id: profileId, holder_jwk: holderJwk } = request.body;
      if (!Object.hasOwn(profiles, profileId))
        return reply.code(404).send({ error: "Unknown profile" });
      try {
        await ES256.getVerifier(holderJwk);
      } catch {
        return reply.code(400).send({ error: "Invalid holder key" });
      }
      const profile = profiles[profileId]!;
      const currentDate = options.clock();
      const iat = Math.floor(currentDate.getTime() / 1000);
      const statusIndex = options.statusStore.allocate();
      const holderKey = {
        kty: holderJwk.kty,
        crv: holderJwk.crv,
        x: holderJwk.x,
        y: holderJwk.y,
      };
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
