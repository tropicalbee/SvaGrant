import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { exportJWK, generateKeyPair, type JWK } from "jose";
import { beforeAll, expect, test } from "vitest";

import { loadConfig } from "../src/config.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const serviceToken = `sgs_${randomBytes(32).toString("base64url")}`;
const receiptUrl =
  "http://gateway.svagrant.localhost/api/v1/verifications/receipt";
let directory: string;
let env: Record<string, string>;
let receipt: { priv: JWK; pub: JWK };

async function keyPair(kid: string) {
  const { privateKey, publicKey } = await generateKeyPair("ES256", {
    extractable: true,
  });
  return {
    priv: { ...(await exportJWK(privateKey)), kid } as JWK,
    pub: { ...(await exportJWK(publicKey)), kid } as JWK,
  };
}

async function file(name: string, value: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, value);
  return path;
}

beforeAll(async () => {
  const scratch = join(root, ".scratch");
  await mkdir(scratch, { recursive: true });
  directory = await mkdtemp(join(scratch, "H2-START-ATTENDANT-config-"));
  receipt = await keyPair("dev-attendant-config");
  const gateway = await keyPair("gateway-config");
  env = {
    SVAGRANT_ATTENDANT_POLICY_FILE: join(
      root,
      "policies/demo-attendant/issue_attendant_pass/1.0.0.yaml",
    ),
    SVAGRANT_ATTENDANT_GATEWAY_TOKEN_SHA256: "a".repeat(64),
    SVAGRANT_ATTENDANT_SERVICE_TOKEN: serviceToken,
    SVAGRANT_ATTENDANT_RECEIPT_JWK_FILE: await file(
      "receipt.jwk.json",
      JSON.stringify(receipt.priv),
    ),
    SVAGRANT_GATEWAY_PUBLIC_JWK_FILE: await file(
      "gateway.jwk.json",
      JSON.stringify(gateway.pub),
    ),
    SVAGRANT_ATTENDANT_SUBJECT_KEY_FILE: await file(
      "subject.key",
      randomBytes(32).toString("base64url"),
    ),
    SVAGRANT_ATTENDANT_ISSUER_JWKS_FILE: await file(
      "issuers.json",
      JSON.stringify({ "https://issuer.synthetic.test": [gateway.pub] }),
    ),
    SVAGRANT_ATTENDANT_GATEWAY_RECEIPT_URL: receiptUrl,
  };
});

async function refusal(change: Record<string, string>): Promise<string> {
  const error = await loadConfig({ ...env, ...change }).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

test("H2-START the attendant builds a complete configuration from files", async () => {
  const config = await loadConfig(env);
  expect(config).toMatchObject({
    serviceId: "demo-attendant",
    verifierId: "demo-attendant",
    serviceToken,
    gatewayTokenSha256: "a".repeat(64),
    gatewayReceiptUrl: receiptUrl,
    statusListUrls: {},
  });
  expect(config.receiptJwk.d).toBeTypeOf("string");
  expect(config.gatewayPublicJwk.d).toBeUndefined();
  expect(config.subjectKey.length).toBeGreaterThanOrEqual(32);
});

test("H2-START every missing or empty required setting is refused", async () => {
  for (const name of Object.keys(env)) {
    const message = `Missing attendant setting ${name}`;
    expect(await refusal({ [name]: "" })).toBe(message);
    const without = { ...env };
    delete without[name];
    await expect(loadConfig(without)).rejects.toThrow(message);
  }
});

test.each([
  ["SERVICE_TOKEN", `sgg_${"A".repeat(43)}`],
  ["GATEWAY_TOKEN_SHA256", "TEST_PRIVATE_hash"],
  ["GATEWAY_RECEIPT_URL", "http://gateway.example.com/TEST_PRIVATE"],
  ["GATEWAY_RECEIPT_URL", "not a url TEST_PRIVATE"],
])("H2-START a bad %s is refused without repeating it", async (name, value) => {
  const message = await refusal({ [`SVAGRANT_ATTENDANT_${name}`]: value });
  expect(message).toMatch(/^Invalid (attendant|gateway) [a-zA-Z ]+$/);
  expect(message).not.toContain(value);
});

test("H2-START unusable key, subject and issuer files are refused without naming the path", async () => {
  const stripped = (key: JWK, name: "d" | "kid") =>
    Object.fromEntries(Object.entries(key).filter(([field]) => field !== name));
  const cases: [string, string, string][] = [
    [
      "SVAGRANT_ATTENDANT_RECEIPT_JWK_FILE",
      JSON.stringify(stripped(receipt.priv, "d")),
      "Invalid attendant key",
    ],
    [
      "SVAGRANT_ATTENDANT_RECEIPT_JWK_FILE",
      JSON.stringify(stripped(receipt.priv, "kid")),
      "Invalid attendant key",
    ],
    [
      "SVAGRANT_GATEWAY_PUBLIC_JWK_FILE",
      JSON.stringify(receipt.priv),
      "Invalid attendant key",
    ],
    [
      "SVAGRANT_ATTENDANT_SUBJECT_KEY_FILE",
      "short",
      "Attendant subject key too short",
    ],
    [
      "SVAGRANT_ATTENDANT_ISSUER_JWKS_FILE",
      "{}",
      "Invalid trusted issuer file",
    ],
    [
      "SVAGRANT_ATTENDANT_ISSUER_JWKS_FILE",
      '{"issuer":{}}',
      "Invalid trusted issuer file",
    ],
    [
      "SVAGRANT_ATTENDANT_ISSUER_JWKS_FILE",
      "",
      "Attendant key or issuer file is unreadable",
    ],
  ];
  for (const [index, [name, content, message]] of cases.entries()) {
    const path = await file(`bad-${index}`, content);
    expect(await refusal({ [name]: path }), `${name} ${index}`).toBe(message);
  }
});

test("H4-PASS the check token is kept as a hash, and anything else is refused", async () => {
  expect(await loadConfig(env)).not.toHaveProperty("checkTokenSha256");
  const hash = "b".repeat(64);
  expect(
    (
      await loadConfig({
        ...env,
        SVAGRANT_ATTENDANT_CHECK_TOKEN_SHA256: hash,
      })
    ).checkTokenSha256,
  ).toBe(hash);
  expect(
    await refusal({
      SVAGRANT_ATTENDANT_CHECK_TOKEN_SHA256: "sgc_" + "A".repeat(43),
    }),
  ).toBe("Invalid attendant check token");
});
