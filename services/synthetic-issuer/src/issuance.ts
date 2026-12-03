import { readFile } from "node:fs/promises";

import { ES256, generateSalt, hasher } from "@owf/crypto";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import type { FastifyInstance } from "fastify";
import type { JWK } from "jose";

interface DemoProfile {
  full_name: string;
  date_of_birth: string;
  residential_address: string;
  gender: string;
  residency_region: string;
}

interface IssuanceOptions {
  issuer: string;
  credentialTtlSeconds: number;
  clock: () => Date;
}

interface IssuanceRequest {
  profile_id: string;
  holder_jwk: JWK;
}

const claims = [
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
  let profiles: Record<string, DemoProfile>;
  try {
    profiles = JSON.parse(
      await readFile(
        new URL("../../../fixtures/identities.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, DemoProfile>;
    for (const name of ["meera", "tara"]) {
      const profile = profiles[name];
      if (
        !profile ||
        !/^\d{4}-\d{2}-\d{2}$/.test(profile.date_of_birth) ||
        new Date(`${profile.date_of_birth}T00:00:00Z`)
          .toISOString()
          .slice(0, 10) !== profile.date_of_birth
      )
        throw new Error("Invalid profile date");
    }
  } catch {
    throw new Error("Invalid synthetic identity fixtures");
  }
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
      const holderKey = {
        kty: holderJwk.kty,
        crv: holderJwk.crv,
        x: holderJwk.x,
        y: holderJwk.y,
      };
      const credential = await sdjwt.issue(
        {
          iss: options.issuer,
          vct: "demo.identity.v1",
          iat,
          exp: iat + options.credentialTtlSeconds,
          cnf: { jwk: holderKey },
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
