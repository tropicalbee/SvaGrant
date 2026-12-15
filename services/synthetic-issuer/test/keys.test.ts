import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterEach, beforeAll, expect, test } from "vitest";
import { exportJWK, generateKeyPair, type JWK } from "jose";

import { buildIssuerApp } from "../src/app.js";

const scratch = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.scratch",
);
beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
});
const apps: Awaited<ReturnType<typeof buildIssuerApp>>[] = [];

async function freshKeyDirectory(): Promise<string> {
  return mkdtemp(join(scratch, "P1-ISSUER-KEYS-"));
}

async function build(keyDirectory: string, logStream?: Writable) {
  const app = await buildIssuerApp({ keyDirectory, logStream });
  apps.push(app);
  return app;
}

function hasPrivateField(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, child]) => key === "d" || hasPrivateField(child),
  );
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

test("PRIV-01 health endpoint returns only fixed public status", async () => {
  const app = await build(await freshKeyDirectory());
  const response = await app.inject({ method: "GET", url: "/healthz" });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: "ok" });
});

test("JWKS returns exactly one ES256 public key with a development kid", async () => {
  const app = await build(await freshKeyDirectory());
  const response = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  expect(response.statusCode).toBe(200);
  const { keys } = response.json<{ keys: JWK[] }>();
  expect(keys).toHaveLength(1);
  expect(keys[0]!).toMatchObject({
    kty: "EC",
    crv: "P-256",
    alg: "ES256",
    use: "sig",
  });
  expect(keys[0]!.kid).toMatch(/^dev-/);
  expect(typeof keys[0]!.x).toBe("string");
  expect(typeof keys[0]!.y).toBe("string");
});

test("JWKS never exposes private fields anywhere in the response", async () => {
  const app = await build(await freshKeyDirectory());
  const response = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  expect(response.statusCode).toBe(200);
  expect(hasPrivateField(response.json<{ keys: JWK[] }>())).toBe(false);
  expect(Object.keys(response.json<{ keys: JWK[] }>().keys[0]!).sort()).toEqual(
    ["alg", "crv", "kid", "kty", "use", "x", "y"],
  );
});

test("restart loads the persisted key without changing its kid or public material", async () => {
  const keyDirectory = await freshKeyDirectory();
  const first = await build(keyDirectory);
  const initial = await first.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  const originalFile = await readFile(
    join(keyDirectory, "issuer-dev.private.jwk.json"),
    "utf8",
  );
  await first.close();
  const second = await build(keyDirectory);
  const restarted = await second.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  expect(restarted.json()).toEqual(initial.json());
  expect(
    (await readFile(
      join(keyDirectory, "issuer-dev.private.jwk.json"),
      "utf8",
    )) === originalFile,
  ).toBe(true);
});

test("creates a missing directory and stores a private development JWK", async () => {
  const keyDirectory = join(await freshKeyDirectory(), randomUUID());
  const app = await build(keyDirectory);
  const privateJwk = JSON.parse(
    await readFile(join(keyDirectory, "issuer-dev.private.jwk.json"), "utf8"),
  ) as JWK & { d: string };
  expect(typeof privateJwk.d === "string" && privateJwk.d.length > 0).toBe(
    true,
  );
  expect(privateJwk).toMatchObject({
    kty: "EC",
    crv: "P-256",
    alg: "ES256",
    use: "sig",
  });
  expect(privateJwk.kid).toMatch(/^dev-/);
  const response = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  expect(response.json<{ keys: JWK[] }>().keys[0]!.kid).toBe(privateJwk.kid);
});

test("request logs and responses do not contain the private scalar, even in a request body", async () => {
  let logs = "";
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logs += chunk.toString();
      callback();
    },
  });
  const keyDirectory = await freshKeyDirectory();
  const app = await build(keyDirectory, logStream);
  const privateJwk = JSON.parse(
    await readFile(join(keyDirectory, "issuer-dev.private.jwk.json"), "utf8"),
  ) as JWK & { d: string };
  const response = await app.inject({
    method: "GET",
    url: "/.well-known/jwks.json",
  });
  await app.inject({
    method: "POST",
    url: "/.well-known/jwks.json",
    payload: { secret: privateJwk.d },
  });
  await app.close();
  expect(logs.length).toBeGreaterThan(0);
  expect(logs.includes(privateJwk.d)).toBe(false);
  expect(response.body.includes(privateJwk.d)).toBe(false);
});

test.each([
  "non-development kid",
  "missing private scalar",
  "wrong curve",
  "corrupt JSON",
  "mismatched public coordinates",
])("refuses stored key with %s", async (fault) => {
  const keyDirectory = await freshKeyDirectory();
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = {
    ...(await exportJWK(privateKey)),
    kid: "dev-invalid-fixture",
    alg: "ES256",
    use: "sig",
  };
  if (fault === "non-development kid") jwk.kid = "production-key";
  if (fault === "missing private scalar") delete jwk.d;
  if (fault === "wrong curve") jwk.crv = "P-384";
  if (fault === "mismatched public coordinates") {
    const other = await generateKeyPair("ES256", { extractable: true });
    jwk.x = (await exportJWK(other.publicKey)).x;
  }
  await writeFile(
    join(keyDirectory, "issuer-dev.private.jwk.json"),
    fault === "corrupt JSON" ? "{" : JSON.stringify(jwk),
    { flag: "wx" },
  );
  await expect(build(keyDirectory).then(() => "accepted")).rejects.toThrow(
    "Invalid issuer development key",
  );
});

test("query-string markers are absent from request logs", async () => {
  const marker = `TEST_PRIVATE_QUERY_${randomUUID()}`;
  let logs = "";
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logs += chunk.toString();
      callback();
    },
  });
  const app = await build(await freshKeyDirectory(), logStream);
  await app.inject({
    method: "GET",
    url: `/.well-known/jwks.json?private=${marker}`,
  });
  await app.close();
  expect(logs.length).toBeGreaterThan(0);
  expect(logs.includes(marker)).toBe(false);
});

test("concurrent first starts publish a complete key and serve the same kid", async () => {
  const keyDirectory = await freshKeyDirectory();
  const started = await Promise.allSettled([
    build(keyDirectory),
    build(keyDirectory),
  ]);
  expect(started.map((result) => result.status)).toEqual([
    "fulfilled",
    "fulfilled",
  ]);
  const responses = await Promise.all(
    apps
      .slice(-2)
      .map((app) =>
        app.inject({ method: "GET", url: "/.well-known/jwks.json" }),
      ),
  );
  expect(responses[0]!.statusCode).toBe(200);
  expect(responses[1]!.statusCode).toBe(200);
  expect(responses[0]!.json<{ keys: JWK[] }>().keys[0]!.kid).toBe(
    responses[1]!.json<{ keys: JWK[] }>().keys[0]!.kid,
  );
  expect(await readdir(keyDirectory)).toEqual(["issuer-dev.private.jwk.json"]);
});
