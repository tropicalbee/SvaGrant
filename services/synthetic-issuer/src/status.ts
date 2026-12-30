import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

import type { FastifyInstance } from "fastify";
import { SignJWT, importJWK, type JWK } from "jose";

export const statusValues = { valid: 0, revoked: 1, suspended: 2 } as const;
export type StatusName = keyof typeof statusValues;
const names: readonly StatusName[] = ["valid", "revoked", "suspended"];
const listTtlSeconds = 300;
const maxEntries = 262144;
const renameWaitsMs = [10, 20, 40, 80, 150];

interface Snapshot {
  version: 1;
  entries: number[];
}

export class StatusStore {
  private entries: number[] = [];

  constructor(private readonly file?: string) {
    if (!file) return;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("Issuer status file is unreadable", { cause: error });
    }
    this.entries = StatusStore.parse(text);
  }

  private static parse(text: string): number[] {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new Error("Issuer status file is malformed", { cause: error });
    }
    const snapshot = value as Partial<Snapshot> | null;
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      Object.keys(snapshot).sort().join(",") !== "entries,version" ||
      snapshot.version !== 1 ||
      !Array.isArray(snapshot.entries) ||
      snapshot.entries.length > maxEntries ||
      snapshot.entries.some((entry) => ![0, 1, 2].includes(entry))
    )
      throw new Error("Issuer status file is malformed");
    return [...snapshot.entries];
  }

  get count(): number {
    return this.entries.length;
  }

  private persist(): void {
    if (!this.file) return;
    const temporary = `${this.file}.tmp`;
    const snapshot: Snapshot = { version: 1, entries: this.entries };
    writeFileSync(temporary, JSON.stringify(snapshot), { mode: 0o600 });
    // Windows: a scanner or indexer holding either file makes rename fail briefly.
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temporary, this.file);
        return;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        const transient = ["EPERM", "EACCES", "EBUSY"].includes(code ?? "");
        const wait = transient ? renameWaitsMs[attempt] : undefined;
        if (wait === undefined) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      }
    }
  }

  allocate(): number {
    if (this.entries.length >= maxEntries)
      throw new Error("Status index exhausted");
    const index = this.entries.length;
    this.entries.push(0);
    try {
      this.persist();
    } catch (error) {
      this.entries.pop();
      throw error;
    }
    return index;
  }

  get(index: number): StatusName | undefined {
    const value = this.entries[index];
    return value === undefined ? undefined : names[value];
  }

  /** Returns false when the transition is not allowed; revoked is final. */
  set(index: number, status: StatusName): boolean {
    const current = this.entries[index];
    if (current === undefined) throw new RangeError("Unknown index");
    if (current === statusValues.revoked && status !== "revoked") return false;
    const previous = current;
    this.entries[index] = statusValues[status];
    try {
      this.persist();
    } catch (error) {
      this.entries[index] = previous;
      throw error;
    }
    return true;
  }

  bytes(): Buffer {
    const list = Buffer.alloc(Math.max(1, Math.ceil(this.entries.length / 4)));
    this.entries.forEach((value, index) => {
      const bit = index * 2;
      list[bit >> 3]! |= value << (bit & 7);
    });
    return list;
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export async function registerStatus(
  app: FastifyInstance,
  privateJwk: JWK,
  options: {
    issuer: string;
    store: StatusStore;
    clock: () => Date;
    adminSecret?: string;
  },
): Promise<void> {
  const uri = `${options.issuer}/status-lists/1`;
  const signingKey = await importJWK(privateJwk, "ES256");
  const errorSchema = {
    type: "object",
    additionalProperties: false,
    required: ["error"],
    properties: { error: { type: "string" } },
  };
  const noQuery = {
    type: "object",
    additionalProperties: false,
    properties: {},
  };

  app.get(
    "/status-lists/1",
    {
      bodyLimit: 1024,
      schema: {
        querystring: noQuery,
        response: { 200: { type: "string" }, 500: errorSchema },
      },
    },
    async (_request, reply) => {
      const issuedAt = Math.floor(options.clock().getTime() / 1000);
      const token = await new SignJWT({
        status_list: {
          bits: 2,
          lst: deflateSync(options.store.bytes()).toString("base64url"),
        },
        ttl: listTtlSeconds,
      })
        .setProtectedHeader({
          alg: "ES256",
          typ: "statuslist+jwt",
          kid: privateJwk.kid!,
        })
        .setSubject(uri)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + listTtlSeconds)
        .sign(signingKey);
      return reply.type("application/statuslist+jwt").send(token);
    },
  );

  const secret = options.adminSecret;
  if (secret === undefined) return;
  if (secret.length < 32) throw new Error("Invalid issuer admin secret");
  const expected = sha256(secret);
  app.post<{ Params: { idx: string }; Body: { status: StatusName } }>(
    "/admin/credentials/:idx/status",
    {
      config: { rateLimit: false },
      bodyLimit: 256,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["idx"],
          properties: { idx: { type: "string", pattern: "^[0-9]{1,9}$" } },
        },
        querystring: noQuery,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["status"],
          properties: { status: { enum: [...names] } },
        },
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            required: ["status"],
            properties: { status: { enum: [...names] } },
          },
          400: errorSchema,
          401: errorSchema,
          404: errorSchema,
          409: errorSchema,
        },
      },
    },
    (request, reply) => {
      const header = request.headers.authorization ?? "";
      const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (!timingSafeEqual(sha256(presented), expected))
        return reply.code(401).send({ error: "Unauthorized" });
      const index = Number(request.params.idx);
      if (options.store.get(index) === undefined)
        return reply.code(404).send({ error: "Unknown credential" });
      if (!options.store.set(index, request.body.status))
        return reply.code(409).send({ error: "Credential is revoked" });
      return { status: request.body.status };
    },
  );
}
