import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { exportJWK, generateKeyPair } from "jose";
import { beforeAll, expect, test, vi } from "vitest";

import { loadVerifierConfig } from "../src/settings.js";
import { publicStatusUrl, statusListFetch } from "../src/status-list.js";

const issuerId = "https://issuer.synthetic.test";
const receiptUrl =
  "http://gateway.svagrant.localhost/api/v1/verifications/receipt";
const policy = { version: "1.0.0", requiredClaims: ["full_name"] };
const token = `sgs_${"A".repeat(43)}`;
let env: Record<string, string>;

beforeAll(async () => {
  const scratch = fileURLToPath(new URL("../../../.scratch/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, "H2-START-settings-"));
  const { privateKey, publicKey } = await generateKeyPair("ES256", {
    extractable: true,
  });
  const publicJwk = await exportJWK(publicKey);
  const write = async (name: string, value: string) => {
    const path = join(directory, name);
    await writeFile(path, value);
    return path;
  };
  env = {
    SVAGRANT_ATTENDANT_POLICY_FILE: await write("policy.yaml", "policy"),
    SVAGRANT_ATTENDANT_SERVICE_TOKEN: token,
    SVAGRANT_ATTENDANT_GATEWAY_TOKEN_SHA256: "a".repeat(64),
    SVAGRANT_ATTENDANT_RECEIPT_JWK_FILE: await write(
      "receipt.jwk.json",
      JSON.stringify({ ...(await exportJWK(privateKey)), kid: "receipt" }),
    ),
    SVAGRANT_GATEWAY_PUBLIC_JWK_FILE: await write(
      "gateway.jwk.json",
      JSON.stringify(publicJwk),
    ),
    SVAGRANT_ATTENDANT_SUBJECT_KEY_FILE: await write(
      "subject.key",
      randomBytes(32).toString("base64url"),
    ),
    SVAGRANT_ATTENDANT_ISSUER_JWKS_FILE: await write(
      "issuers.json",
      JSON.stringify({ [issuerId]: [publicJwk] }),
    ),
    SVAGRANT_ATTENDANT_GATEWAY_RECEIPT_URL: receiptUrl,
    SVAGRANT_ATTENDANT_STATUS_LISTS: JSON.stringify({
      [issuerId]: publicStatusUrl,
    }),
  };
});

test("H2-START the shared loader reads the named service's settings", async () => {
  const parse = vi.fn(() => policy);
  const config = await loadVerifierConfig(env, "attendant", parse);
  expect(parse.mock.calls).toEqual([["policy"]]);
  expect(config).toMatchObject({
    policyVersion: "1.0.0",
    requiredClaims: ["full_name"],
    serviceToken: token,
    gatewayTokenSha256: "a".repeat(64),
    gatewayReceiptUrl: receiptUrl,
    statusListUrls: { [issuerId]: publicStatusUrl },
  });
  await expect(loadVerifierConfig(env, "hospital", parse)).rejects.toThrow(
    "Missing hospital setting SVAGRANT_HOSPITAL_POLICY_FILE",
  );
});

test.each([
  "not a url TEST_PRIVATE",
  "http://gateway.example.com/receipt",
  "https://user:pw@gateway.example.com/receipt",
])(
  "H2-START receipt address %s is refused with a fixed message",
  async (url) => {
    await expect(
      loadVerifierConfig(
        { ...env, SVAGRANT_ATTENDANT_GATEWAY_RECEIPT_URL: url },
        "attendant",
        () => policy,
      ),
    ).rejects.toThrow(/^Invalid gateway receipt URL$/);
  },
);

test("ISSUE-061 an https issuer on another host serves the public status list", async () => {
  const base = vi.fn<typeof fetch>(() => Promise.resolve(new Response()));
  await statusListFetch("https://issuer.example.com", base)(publicStatusUrl);
  expect(base.mock.calls[0]?.[0]).toBe(
    "https://issuer.example.com/status-lists/1",
  );
});

test.each([issuerId, `${issuerId}:3001/path`, "http://issuer.example.com"])(
  "ISSUE-061 issuer address %s is refused",
  (address) => {
    expect(() => statusListFetch(address)).toThrow(
      "Invalid issuer address for the status list",
    );
  },
);
