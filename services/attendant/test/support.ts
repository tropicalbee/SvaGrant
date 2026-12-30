import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { deflateSync } from "node:zlib";

import { ES256, generateSalt, hasher } from "@owf/crypto";
import { KbJwt, uint8ArrayToBase64Url, type KbJwtPayload } from "@sd-jwt/core";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import { SignJWT, exportJWK, generateKeyPair, importJWK, type JWK } from "jose";

import { buildAttendantApp, type AttendantConfig } from "../src/app.js";
import type { IssuedReceipt } from "../src/repository.js";
import { memoryRepository } from "./memory-repository.js";

export const now = new Date("2026-12-04T00:00:00Z");
export const nowSeconds = Math.floor(now.getTime() / 1000);
export const issuerId = "https://issuer.synthetic.test";
export const verifierId = "demo-attendant";
export const policyVersion = "1.0.0";
export const requiredClaims = ["full_name", "age_over_18"];
export const fullName = "Meera Demo TEST_PRIVATE_NAME_7F2A";
export const birthDate = "1964-05-12";
export const address = "Synthetic Address TEST_PRIVATE_ADDRESS_9C31";
export const department = "Cardiology TEST_PRIVATE_DEPARTMENT_5D18";
export const appointmentReason =
  "Chest pain follow-up TEST_PRIVATE_REASON_2B77";

export const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export async function exportedKeyPair(kid: string) {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const priv: JWK = {
    ...(await exportJWK(privateKey)),
    kid,
    alg: "ES256",
    use: "sig",
  };
  const pub: JWK = {
    kty: priv.kty,
    crv: priv.crv,
    x: priv.x,
    y: priv.y,
    kid,
    alg: "ES256",
    use: "sig",
  };
  return { priv, pub };
}

type Pair = Awaited<ReturnType<typeof ES256.generateKeyPair>>;
export const statusUrl = `${issuerId}/status-lists/1`;

export interface Credential {
  statusToken: (entry?: number, issuedAt?: number) => Promise<string>;
  credential: string;
  holder: Pair;
  issuerKey: JWK;
}

export async function mintCredential(
  claims: Record<string, unknown> = {
    full_name: fullName,
    date_of_birth: birthDate,
    residential_address: address,
    age_over_18: true,
    department,
  },
  credentialStatusUri: string = statusUrl,
): Promise<Credential> {
  const signing = await ES256.generateKeyPair();
  const issuerKey: JWK = { ...signing.publicKey, kid: `dev-${randomUUID()}` };
  const holder = await ES256.generateKeyPair();
  const instance = new SdJwtVcInstance({
    hasher,
    saltGenerator: generateSalt,
    signer: await ES256.getSigner(signing.privateKey),
    signAlg: "ES256",
  });
  const credential = await instance.issue(
    {
      iss: issuerId,
      id: randomUUID(),
      status: { status_list: { idx: 0, uri: credentialStatusUri } },
      iat: nowSeconds,
      exp: nowSeconds + 3600,
      vct: "demo.identity.v1",
      cnf: {
        jwk: {
          kty: holder.publicKey.kty,
          crv: holder.publicKey.crv,
          x: holder.publicKey.x,
          y: holder.publicKey.y,
        },
      },
      ...claims,
    },
    { _sd: Object.keys(claims) } as never,
    { header: { kid: issuerKey.kid } },
  );
  const statusToken = async (entry = 0, issuedAt = nowSeconds) =>
    new SignJWT({
      status_list: {
        bits: 2,
        lst: deflateSync(Buffer.from([entry])).toString("base64url"),
      },
      ttl: 300,
    })
      .setProtectedHeader({
        alg: "ES256",
        typ: "statuslist+jwt",
        kid: issuerKey.kid!,
      })
      .setSubject(statusUrl)
      .setIssuedAt(issuedAt)
      .setExpirationTime(nowSeconds + 300)
      .sign(
        await importJWK({ ...signing.privateKey, kid: issuerKey.kid }, "ES256"),
      );
  return { credential, holder, issuerKey, statusToken };
}

export async function present(
  fixture: Credential,
  options: {
    nonce: string;
    audience?: string;
    claims?: string[];
    overrides?: Partial<KbJwtPayload>;
  },
): Promise<string> {
  const base = await new SdJwtVcInstance({ hasher }).present(
    fixture.credential,
    Object.fromEntries(
      (options.claims ?? requiredClaims).map((claim) => [claim, true]),
    ),
  );
  const kb = new KbJwt({
    header: { typ: "kb+jwt", alg: "ES256" },
    payload: {
      iat: nowSeconds,
      aud: options.audience ?? verifierId,
      nonce: options.nonce,
      sd_hash: uint8ArrayToBase64Url(hasher(base, "sha-256")),
      ...options.overrides,
    },
  });
  return (
    base + (await kb.sign(await ES256.getSigner(fixture.holder.privateKey)))
  );
}

// Persistence substitute for the challenge store; it mirrors atomic single use.
export function memoryChallenges() {
  const rows = new Map<string, { ref: string; used: boolean; expires: Date }>();
  return {
    isConsumed(nonce: string) {
      return rows.get(sha256(nonce))?.used === true;
    },
    issue(requestRef: string, notAfter?: Date) {
      const nonce = randomBytes(32).toString("base64url");
      const limit = now.getTime() + 300000;
      const expiresAt = new Date(Math.min(limit, notAfter?.getTime() ?? limit));
      rows.set(sha256(nonce), {
        ref: requestRef,
        used: false,
        expires: expiresAt,
      });
      return Promise.resolve({ nonce, expiresAt });
    },
    consume(nonce: string) {
      const row = rows.get(sha256(nonce));
      if (!row || row.used || row.expires <= now)
        return Promise.resolve({
          ok: false as const,
          code: "NONCE_REPLAY" as const,
        });
      row.used = true;
      return Promise.resolve({ ok: true as const, requestRef: row.ref });
    },
    consumeHash(verifier: string, hash: string, at: Date) {
      const row = rows.get(hash);
      if (verifier !== verifierId || !row || row.used || row.expires <= at)
        return Promise.resolve({
          ok: false as const,
          code: "NONCE_REPLAY" as const,
        });
      row.used = true;
      return Promise.resolve({ ok: true as const, requestRef: row.ref });
    },
  };
}

export interface AuthorizationOptions {
  claims?: Record<string, unknown>;
  remove?: string[];
  issuer?: string;
  audience?: string | string[];
  issuedAt?: number;
  expiresAt?: number;
  algorithm?: "ES256" | "HS256" | "none";
  signWith?: JWK;
}

export async function makeHarness(
  options: {
    issuer?: Credential;
    subjectKey?: Buffer;
    now?: () => Date;
  } = {},
) {
  const memory = memoryRepository();
  const challenges = memoryChallenges();
  const repository = memory.repository;
  const gatewayKey = await exportedKeyPair("gateway-test");
  const receiptKey = await exportedKeyPair("dev-attendant-test");
  const token = `sgg_${randomBytes(32).toString("base64url")}`;
  const serviceToken = `sgs_${randomBytes(32).toString("base64url")}`;
  const checkToken = `sgc_${randomBytes(32).toString("base64url")}`;
  const sent: { url: string; init: RequestInit }[] = [];
  const logs: string[] = [];
  let gatewayStatus = 201;
  // Outcomes of the next gateway calls; afterwards gatewayStatus answers.
  const gatewayQueue: (() => Promise<Response>)[] = [];
  const statusFetches: string[] = [];
  let statusResponse: () => Promise<Response> = async () =>
    options.issuer
      ? new Response(await options.issuer.statusToken(), {
          status: 200,
          headers: { "content-type": "application/statuslist+jwt" },
        })
      : new Response("", { status: 404 });
  const config: AttendantConfig = {
    serviceId: "demo-attendant",
    verifierId,
    policyVersion,
    requiredClaims: [...requiredClaims],
    gatewayTokenSha256: sha256(token),
    checkTokenSha256: sha256(checkToken),
    serviceToken,
    gatewayReceiptUrl:
      "http://gateway.svagrant.localhost/api/v1/verifications/receipt",
    receiptJwk: receiptKey.priv,
    gatewayPublicJwk: gatewayKey.pub,
    subjectKey: options.subjectKey ?? randomBytes(32),
    trustedIssuers: options.issuer
      ? { [issuerId]: [options.issuer.issuerKey] }
      : {},
    statusListUrls: { [issuerId]: statusUrl },
  };
  const app = buildAttendantApp({
    config,
    repository,
    challenges,
    now: options.now ?? (() => now),
    fetchImpl: (url, init) => {
      const requested =
        typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (requested.includes("/status-lists/")) {
        statusFetches.push(requested);
        return statusResponse();
      }
      sent.push({
        url:
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.href
              : url.url,
        init: init ?? {},
      });
      const queued = gatewayQueue.shift();
      if (queued) return queued();
      return Promise.resolve(
        new Response("{}", {
          status: gatewayStatus,
          headers: { "content-type": "application/json" },
        }),
      );
    },
    logStream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs.push(chunk.toString());
        callback();
      },
    }),
  });
  const bearer = { authorization: `Bearer ${token}` };

  async function challenge(overrides: Record<string, unknown> = {}) {
    const challengeRef = randomUUID();
    const response = await app.inject({
      method: "POST",
      url: "/verifications/challenges",
      headers: bearer,
      payload: {
        challenge_ref: challengeRef,
        consent_request_id: randomUUID(),
        verification_request_id: randomUUID(),
        workflow_id: randomUUID(),
        operation: "issue_attendant_pass",
        policy_version: policyVersion,
        required_claims: requiredClaims,
        ...overrides,
      },
    });
    if (response.statusCode !== 200)
      throw new Error(`challenge failed ${response.statusCode}`);
    return {
      challenge_ref:
        (overrides.challenge_ref as string | undefined) ?? challengeRef,
      ...response.json<{
        nonce: string;
        audience: string;
        expires_at: string;
      }>(),
    };
  }

  function submit(payload: Record<string, unknown>) {
    return app.inject({
      method: "POST",
      url: "/verifications/presentations",
      payload,
    });
  }

  async function seedReceipt(
    result: "VERIFIED" | "REJECTED" = "VERIFIED",
    subject: string = randomUUID(),
  ): Promise<IssuedReceipt> {
    const receipt: IssuedReceipt = {
      receiptRef: randomUUID(),
      serviceSubjectRef: subject,
      workflowId: randomUUID(),
      operation: "issue_attendant_pass",
      result,
    };
    await repository.recordReceipt(receipt);
    return receipt;
  }

  async function authorization(
    receipt: IssuedReceipt,
    custom: AuthorizationOptions = {},
  ): Promise<{ jwt: string; idempotencyKey: string }> {
    const idempotencyKey = randomUUID();
    const payload: Record<string, unknown> = {
      idempotency_key: idempotencyKey,
      workflow_id: receipt.workflowId,
      operation: "issue_attendant_pass",
      receipt_ref: receipt.receiptRef,
      service_subject_ref: receipt.serviceSubjectRef,
      intent_ref: null,
      intent_version: null,
      ...custom.claims,
    };
    for (const name of custom.remove ?? []) delete payload[name];
    const key = custom.signWith ?? gatewayKey.priv;
    const algorithm = custom.algorithm ?? "ES256";
    const issuedAt = custom.issuedAt ?? nowSeconds;
    const builder = new SignJWT(payload)
      .setIssuer(custom.issuer ?? "svagrant-gateway")
      .setAudience(custom.audience ?? "demo-attendant")
      .setJti(randomUUID())
      .setIssuedAt(issuedAt)
      .setExpirationTime(custom.expiresAt ?? issuedAt + 60);
    let jwt: string;
    if (algorithm === "none") {
      const encode = (value: unknown) =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
      const body = (
        await builder
          .setProtectedHeader({ alg: "ES256" })
          .sign(await importJWK(gatewayKey.priv, "ES256"))
      ).split(".")[1]!;
      jwt = `${encode({ alg: "none" })}.${body}.`;
    } else if (algorithm === "HS256") {
      jwt = await builder
        .setProtectedHeader({ alg: "HS256" })
        .sign(randomBytes(32));
    } else {
      jwt = await builder
        .setProtectedHeader({ alg: "ES256", kid: "gateway-test" })
        .sign(await importJWK(key, "ES256"));
    }
    return { jwt, idempotencyKey };
  }

  function execute(jwt: string, withBearer = true) {
    return app.inject({
      method: "POST",
      url: "/operations/execute",
      headers: withBearer ? bearer : {},
      payload: { authorization: jwt },
    });
  }

  return {
    app,
    memory,
    token,
    serviceToken,
    checkToken,
    bearer,
    gatewayKey,
    receiptKey,
    config,
    challenges,
    sent,
    logs,
    statusFetches,
    setStatusResponse(handler: () => Promise<Response>) {
      statusResponse = handler;
    },
    setGatewayStatus(status: number) {
      gatewayStatus = status;
    },
    queueGateway(...outcomes: (() => Promise<Response>)[]) {
      gatewayQueue.push(...outcomes);
    },
    challenge,
    submit,
    seedReceipt,
    authorization,
    execute,
  };
}
