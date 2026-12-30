import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { calculateJwkThumbprint } from "jose";
import { beforeAll, expect, test } from "vitest";

import { deriveSubjectRef } from "../src/subject.js";
import { loadConfig, parsePolicy } from "../src/config.js";
import { exportedKeyPair, sha256 } from "./support.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const policyFile = join(
  root,
  "policies/demo-hospital/book_appointment/1.0.0.yaml",
);
let directory: string;
let env: Record<string, string>;

beforeAll(async () => {
  const scratch = join(root, ".scratch");
  await mkdir(scratch, { recursive: true });
  directory = await mkdtemp(join(scratch, "MVP-4-HOSPITAL-config-"));
  const receipt = await exportedKeyPair("dev-hospital-config");
  const gateway = await exportedKeyPair("gateway-config");
  const serviceToken = `sgs_${randomBytes(32).toString("base64url")}`;
  const gatewayToken = `sgg_${randomBytes(32).toString("base64url")}`;
  const write = async (name: string, value: string) => {
    const path = join(directory, name);
    await writeFile(path, value);
    return path;
  };
  env = {
    SVAGRANT_HOSPITAL_POLICY_FILE: policyFile,
    SVAGRANT_HOSPITAL_GATEWAY_TOKEN_SHA256: sha256(gatewayToken),
    SVAGRANT_HOSPITAL_SERVICE_TOKEN: serviceToken,
    SVAGRANT_HOSPITAL_RECEIPT_JWK_FILE: await write(
      "receipt.jwk.json",
      JSON.stringify(receipt.priv),
    ),
    SVAGRANT_GATEWAY_PUBLIC_JWK_FILE: await write(
      "gateway.jwk.json",
      JSON.stringify(gateway.pub),
    ),
    SVAGRANT_HOSPITAL_SUBJECT_KEY_FILE: await write(
      "subject.key",
      randomBytes(32).toString("base64url"),
    ),
    SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE: await write(
      "issuers.json",
      JSON.stringify({ "https://issuer.synthetic.test": [gateway.pub] }),
    ),
    SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL:
      "http://gateway.svagrant.localhost/api/v1/verifications/receipt",
  };
});

test("parsePolicy reads the version and the exact required claims from the reviewed policy file", async () => {
  const policy = parsePolicy(await readFile(policyFile, "utf8"));
  expect(policy).toEqual({
    version: "1.0.0",
    requiredClaims: ["full_name", "date_of_birth"],
  });
});

test("parsePolicy fails closed on a policy without required claims or a version", () => {
  expect(() => parsePolicy("version: 1.0.0\n")).toThrow();
  expect(() =>
    parsePolicy("credential_requirements:\n  required_claims:\n"),
  ).toThrow();
  expect(() =>
    parsePolicy(
      "credential_requirements:\n  required_claims:\n    - a\n    - a\n",
    ),
  ).toThrow();
});

test("loadConfig builds a complete configuration from files", async () => {
  const config = await loadConfig(env);
  expect(config.serviceId).toBe("demo-hospital");
  expect(config.requiredClaims).toEqual(["full_name", "date_of_birth"]);
  expect(config.policyVersion).toBe("1.0.0");
  expect(config.receiptJwk.d).toBeTypeOf("string");
  expect(config.gatewayPublicJwk.d).toBeUndefined();
  expect(config.subjectKey.length).toBeGreaterThanOrEqual(32);
  // Unset: the app makes the slots when they are asked for.
  expect(config.slots).toEqual([]);
});

test("loadConfig fails closed for every missing or invalid setting", async () => {
  for (const name of Object.keys(env)) {
    await expect(loadConfig({ ...env, [name]: "" })).rejects.toThrow();
    const without = { ...env };
    delete without[name];
    await expect(loadConfig(without)).rejects.toThrow();
  }
  await expect(
    loadConfig({
      ...env,
      SVAGRANT_HOSPITAL_RECEIPT_JWK_FILE: join(directory, "missing.json"),
    }),
  ).rejects.toThrow();
  await expect(
    loadConfig({
      ...env,
      SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL: "ftp://gateway.example/receipt",
    }),
  ).rejects.toThrow();
  await expect(
    loadConfig({
      ...env,
      SVAGRANT_HOSPITAL_SERVICE_TOKEN: "sgg_" + "A".repeat(43),
    }),
  ).rejects.toThrow();
  await expect(
    loadConfig({ ...env, SVAGRANT_HOSPITAL_GATEWAY_TOKEN_SHA256: "xyz" }),
  ).rejects.toThrow();
});

test("loadConfig refuses a gateway key file that holds a private key and a short subject key", async () => {
  const gateway = await exportedKeyPair("gateway-private");
  const privatePath = join(directory, "gateway-private.json");
  await writeFile(privatePath, JSON.stringify(gateway.priv));
  await expect(
    loadConfig({ ...env, SVAGRANT_GATEWAY_PUBLIC_JWK_FILE: privatePath }),
  ).rejects.toThrow();
  const shortPath = join(directory, "short.key");
  await writeFile(shortPath, "short");
  await expect(
    loadConfig({ ...env, SVAGRANT_HOSPITAL_SUBJECT_KEY_FILE: shortPath }),
  ).rejects.toThrow();
  const publicOnly = join(directory, "receipt-public.json");
  await writeFile(publicOnly, JSON.stringify(gateway.pub));
  await expect(
    loadConfig({ ...env, SVAGRANT_HOSPITAL_RECEIPT_JWK_FILE: publicOnly }),
  ).rejects.toThrow();
});

test("H2-START loadConfig refuses a key without a kid and an empty or malformed issuer file", async () => {
  const { priv } = await exportedKeyPair("receipt-no-kid");
  const withoutKid = Object.fromEntries(
    Object.entries(priv).filter(([field]) => field !== "kid"),
  );
  const cases: [string, string, string][] = [
    [
      "SVAGRANT_HOSPITAL_RECEIPT_JWK_FILE",
      JSON.stringify(withoutKid),
      "Invalid hospital key",
    ],
    ["SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE", "{}", "Invalid trusted issuer file"],
    [
      "SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE",
      '{"issuer":{}}',
      "Invalid trusted issuer file",
    ],
    [
      "SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE",
      "",
      "Hospital key or issuer file is unreadable",
    ],
  ];
  for (const [index, [name, content, message]] of cases.entries()) {
    const path = join(directory, `h2-bad-${index}`);
    await writeFile(path, content);
    await expect(
      loadConfig({ ...env, [name]: path }),
      `${name} ${index}`,
    ).rejects.toThrow(message);
  }
});

test("H2-START loadConfig errors repeat neither a token nor a path", async () => {
  const token = "sgg_" + "A".repeat(43);
  await expect(
    loadConfig({ ...env, SVAGRANT_HOSPITAL_SERVICE_TOKEN: token }),
  ).rejects.toThrow(/^Invalid hospital service token$/);
  await expect(
    loadConfig({
      ...env,
      SVAGRANT_HOSPITAL_SUBJECT_KEY_FILE: join(directory, "absent.key"),
    }),
  ).rejects.toThrow(/^Hospital subject key is unreadable$/);
  await expect(
    loadConfig({
      ...env,
      SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL: "not a url TEST_PRIVATE",
    }),
  ).rejects.toThrow(/^Invalid gateway receipt URL$/);
});

test("deriveSubjectRef is stable per holder key and differs under another service key", async () => {
  const holder = (await exportedKeyPair("holder")).pub;
  const keyA = randomBytes(32);
  const keyB = randomBytes(32);
  const first = await deriveSubjectRef(holder, keyA);
  expect(await deriveSubjectRef({ ...holder }, keyA)).toBe(first);
  expect(first).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  expect(await deriveSubjectRef(holder, keyB)).not.toBe(first);
  const other = (await exportedKeyPair("holder-2")).pub;
  expect(await deriveSubjectRef(other, keyA)).not.toBe(first);
  expect(await calculateJwkThumbprint(holder)).not.toContain(first);
});

test("U2 loadConfig reads the per-issuer status list URLs and refuses unsafe ones", async () => {
  const issuer = "https://issuer.synthetic.test";
  const good = `${issuer}/status-lists/1`;
  expect(
    (
      await loadConfig({
        ...env,
        SVAGRANT_HOSPITAL_STATUS_LISTS: JSON.stringify({ [issuer]: good }),
      })
    ).statusListUrls,
  ).toEqual({ [issuer]: good });
  expect((await loadConfig(env)).statusListUrls).toEqual({});
  for (const bad of [
    "not json",
    "[]",
    JSON.stringify({ [issuer]: 5 }),
    JSON.stringify({ [issuer]: "http://issuer.example/status" }),
    JSON.stringify({ [issuer]: `${good}?x=1` }),
    JSON.stringify({ [issuer]: "https://user:pw@issuer.example/s" }),
  ])
    await expect(
      loadConfig({ ...env, SVAGRANT_HOSPITAL_STATUS_LISTS: bad }),
    ).rejects.toThrow();
});

test("P3-ALT loadConfig keeps only the SHA-256 of a valid officer token", async () => {
  const officerToken = `sgo_${randomBytes(32).toString("base64url")}`;
  const config = await loadConfig({
    ...env,
    SVAGRANT_HOSPITAL_OFFICER_TOKEN: officerToken,
  });
  expect(config.officerTokenSha256).toBe(sha256(officerToken));
  expect(JSON.stringify(config)).not.toContain(officerToken);
  expect((await loadConfig(env)).officerTokenSha256).toBeUndefined();
  for (const bad of ["sgg_" + "A".repeat(43), "short", "sgo_" + "A".repeat(42)])
    await expect(
      loadConfig({ ...env, SVAGRANT_HOSPITAL_OFFICER_TOKEN: bad }),
    ).rejects.toThrow();
});

test("H4-PASS the pass check is off without a token, and keeps the token to a private address", async () => {
  expect(await loadConfig(env)).not.toHaveProperty("passCheck");
  const token = "sgc_" + "A".repeat(43);
  const set = {
    ...env,
    SVAGRANT_ATTENDANT_CHECK_TOKEN: token,
    SVAGRANT_ATTENDANT_URL: "http://attendant.svagrant.localhost:3004",
  };
  expect((await loadConfig(set)).passCheck).toEqual({
    url: set.SVAGRANT_ATTENDANT_URL,
    token,
  });
  for (const change of [
    { SVAGRANT_ATTENDANT_CHECK_TOKEN: "sgs_" + "A".repeat(43) },
    { SVAGRANT_ATTENDANT_URL: "" },
    { SVAGRANT_ATTENDANT_URL: "http://attendant.example" },
  ])
    await expect(loadConfig({ ...set, ...change })).rejects.toThrow(
      "Invalid attendant",
    );
});

test("ISSUE-059 the page address is an https or local origin, else the start stops", async () => {
  expect((await loadConfig(env)).pageUrl).toBe("http://localhost:5173");
  for (const [value, origin] of [
    ["https://app.synthetic.test/", "https://app.synthetic.test"],
    ["http://localhost:4000", "http://localhost:4000"],
    ["http://app.localhost:4000", "http://app.localhost:4000"],
  ])
    expect(
      (await loadConfig({ ...env, SVAGRANT_PAGE_URL: value! })).pageUrl,
    ).toBe(origin);
  for (const value of [
    "http://app.example.com",
    "http://localhost.example.com",
    "javascript:alert(1)",
    "https://user:password@app.synthetic.test",
    "https://app.synthetic.test/path",
    "https://app.synthetic.test/?a=1",
    "https://app.synthetic.test/#x",
    "not a url",
  ])
    await expect(
      loadConfig({ ...env, SVAGRANT_PAGE_URL: value }),
    ).rejects.toThrow("Invalid page URL");
});

test("ISSUE-059 plain localhost is allowed for the page only", async () => {
  await expect(
    loadConfig({
      ...env,
      SVAGRANT_HOSPITAL_PUBLIC_BASE_URL: "http://localhost:3003",
    }),
  ).rejects.toThrow("Invalid hospital public base URL");
});
