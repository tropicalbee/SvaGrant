import { createHash, randomBytes } from "node:crypto";

import type { FastifyPluginCallback } from "fastify";

import { signRequestObject } from "../../../packages/verifier-core/src/request-object.js";
import { validatePublicBaseUrl, type HospitalConfig } from "./config.js";

type ReadResult =
  | { ok: true; token: string }
  | {
      ok: false;
      status: 404 | 410;
      code: "NOT_FOUND" | "REQUEST_URI_REPLAYED" | "REQUEST_URI_EXPIRED";
    };
export interface RequestStore {
  put(token: string, expiresAt: Date, now: Date): string | undefined;
  take(id: string, now: Date): ReadResult;
  remove(id: string): void;
}
interface Row {
  token: string;
  expiresAt: number;
  served: boolean;
}
export class MemoryRequestStore implements RequestStore {
  private readonly rows = new Map<string, Row>();
  put(token: string, expiresAt: Date, now: Date): string | undefined {
    const expired = [...this.rows]
      .filter(([, row]) => row.expiresAt <= now.getTime())
      .sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (const [id] of expired) this.rows.delete(id);
    if (this.rows.size >= 1000) return undefined;
    let id = randomBytes(32).toString("base64url");
    while (this.rows.has(id)) id = randomBytes(32).toString("base64url");
    this.rows.set(id, { token, expiresAt: expiresAt.getTime(), served: false });
    return id;
  }
  take(id: string, now: Date): ReadResult {
    const row = this.rows.get(id);
    if (!row) return { ok: false, status: 404, code: "NOT_FOUND" };
    if (row.expiresAt <= now.getTime())
      return { ok: false, status: 410, code: "REQUEST_URI_EXPIRED" };
    if (row.served)
      return { ok: false, status: 410, code: "REQUEST_URI_REPLAYED" };
    row.served = true;
    return { ok: true, token: row.token };
  }
  remove(id: string): void {
    this.rows.delete(id);
  }
}

export function openid4vpUri(clientId: string, requestUri: string): string {
  return (
    "openid4vp://?" +
    new URLSearchParams({
      client_id: clientId,
      request_uri: requestUri,
    }).toString()
  );
}

export function createRequestIssuer(
  config: HospitalConfig,
  store: RequestStore,
  now: () => Date,
) {
  const origin = validatePublicBaseUrl(
    config.publicBaseUrl ?? "http://hospital.svagrant.localhost",
  );
  const ttl = config.requestTtlSeconds ?? 300;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 600)
    throw new Error("Invalid hospital request TTL");
  return {
    async issue(nonce: string, challengeExpiry: Date) {
      const current = now();
      const state = randomBytes(32).toString("base64url");
      const expiresAt = new Date(
        Math.floor(
          Math.min(challengeExpiry.getTime(), current.getTime() + ttl * 1000) /
            1000,
        ) * 1000,
      );
      const token = await signRequestObject(config.receiptJwk, {
        clientId: config.verifierId,
        responseUri: origin + "/verifications/presentations",
        nonce,
        state,
        claims: config.requiredClaims,
        policyClaims: config.requiredClaims,
        now: current,
        expiresAt,
      });
      const id = store.put(token, expiresAt, current);
      if (!id) return undefined;
      return {
        requestId: id,
        requestUri: origin + "/oid4vp/requests/" + id,
        state,
        stateSha256: createHash("sha256").update(state).digest("hex"),
      };
    },
  };
}

export const requestObjectPlugin: FastifyPluginCallback<{
  store: RequestStore;
  now: () => Date;
}> = (app, options, done) => {
  app.get<{ Params: { id: string } }>(
    "/oid4vp/requests/:id",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const result = /^[A-Za-z0-9_-]{43}$/.test(request.params.id)
        ? options.store.take(request.params.id, options.now())
        : {
            ok: false as const,
            status: 404 as const,
            code: "NOT_FOUND" as const,
          };
      if (!result.ok)
        return reply
          .code(result.status)
          .send({ error: { code: result.code, message: result.code } });
      return reply.type("application/oauth-authz-req+jwt").send(result.token);
    },
  );
  done();
};
