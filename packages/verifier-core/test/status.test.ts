import { deflateSync } from "node:zlib";

import { ES256 } from "@owf/crypto";
import { afterAll, beforeAll, expect, test } from "vitest";

import { verifyPresentation, type VerifyErrorCode } from "../src/index.js";
import {
  basePresentation,
  bind,
  closeFixtures,
  expected,
  mintStatusList,
  mintedFixture,
  nowSeconds,
  statusUri,
  type CredentialFixture,
} from "./fixtures.js";

let fixture: CredentialFixture;
beforeAll(async () => {
  fixture = await mintedFixture();
});
afterAll(closeFixtures);

async function outcome(
  statusList: { uri: string; token: string } | undefined,
  candidate = fixture,
  overrides: Parameters<typeof bind>[2] = {},
) {
  const presentation = await bind(
    await basePresentation(candidate),
    candidate.holder.privateKey,
    overrides,
  );
  return verifyPresentation(presentation, {
    ...expected(candidate),
    statusList: statusList as never,
  });
}

async function listWith(
  options: Parameters<typeof mintStatusList>[2] = {},
  uri = statusUri,
) {
  return {
    uri,
    token: await mintStatusList(
      fixture.issuerSigner!,
      fixture.key.kid,
      options,
    ),
  };
}

async function expectCode(
  list: { uri: string; token: string } | undefined,
  code: VerifyErrorCode,
) {
  expect(await outcome(list)).toEqual({ ok: false, code });
}

test("VC-01: a valid status list lets the credential through", async () => {
  expect((await outcome(await listWith({ entries: [0] }))).ok).toBe(true);
});

test("VC-13: a revoked credential is refused", async () => {
  await expectCode(await listWith({ entries: [1] }), "CREDENTIAL_REVOKED");
});

test("VC-14: a suspended credential is refused", async () => {
  await expectCode(await listWith({ entries: [2] }), "CREDENTIAL_SUSPENDED");
});

test("VC-15: an unknown status value is refused", async () => {
  await expectCode(await listWith({ entries: [3] }), "STATUS_UNAVAILABLE");
});

test("VC-15: an index beyond the list is refused", async () => {
  const short = await mintedFixture();
  const config = await outcome(
    {
      uri: statusUri,
      token: await mintStatusList(short.issuerSigner!, short.key.kid, {
        lst: deflateSync(Buffer.alloc(0)).toString("base64url"),
      }),
    },
    short,
  );
  expect(config).toEqual({ ok: false, code: "STATUS_UNAVAILABLE" });
});

test.each([
  ["missing statusList", undefined],
  ["empty token", { uri: statusUri, token: "" }],
  ["empty uri", { uri: "", token: "x.y.z" }],
  ["not a jwt", { uri: statusUri, token: "not-a-jwt" }],
])("VC-16: %s is STATUS_UNAVAILABLE", async (_name, list) => {
  await expectCode(list, "STATUS_UNAVAILABLE");
});

test("VC-16: an expired list is refused", async () => {
  await expectCode(
    await listWith({ iat: nowSeconds - 600, exp: nowSeconds - 1 }),
    "STATUS_UNAVAILABLE",
  );
});

test("VC-16: a list issued in the future is refused", async () => {
  await expectCode(
    await listWith({ iat: nowSeconds + 60, exp: nowSeconds + 360 }),
    "STATUS_UNAVAILABLE",
  );
});

test("ISSUE-051 VC-16: a list issued within the 5 s clock leeway is accepted", async () => {
  const list = await listWith({ iat: nowSeconds + 5, exp: nowSeconds + 300 });
  expect((await outcome(list)).ok).toBe(true);
});

test("ISSUE-051 VC-16: a list issued 6 s ahead is refused", async () => {
  await expectCode(
    await listWith({ iat: nowSeconds + 6, exp: nowSeconds + 300 }),
    "STATUS_UNAVAILABLE",
  );
});

test("VC-16: a list signed by another key is refused", async () => {
  const other = await ES256.generateKeyPair();
  const forged = await mintStatusList(
    await ES256.getSigner(other.privateKey),
    fixture.key.kid,
  );
  await expectCode({ uri: statusUri, token: forged }, "STATUS_UNAVAILABLE");
});

test("VC-16: a list with an unknown kid is refused", async () => {
  const token = await mintStatusList(fixture.issuerSigner!, "dev-unknown");
  await expectCode({ uri: statusUri, token }, "STATUS_UNAVAILABLE");
});

test("VC-16: a list with the wrong typ is refused", async () => {
  await expectCode(await listWith({ typ: "dc+sd-jwt" }), "STATUS_UNAVAILABLE");
});

test("VC-16: a list whose sub differs from the configured uri is refused", async () => {
  await expectCode(
    await listWith({ sub: "https://other.invalid/status-lists/1" }),
    "STATUS_UNAVAILABLE",
  );
});

test("VC-16: a list with bits other than 2 is refused", async () => {
  await expectCode(await listWith({ bits: 1 }), "STATUS_UNAVAILABLE");
});

test("VC-16: a decompression bomb is refused", async () => {
  await expectCode(
    await listWith({
      lst: deflateSync(Buffer.alloc(2_000_000)).toString("base64url"),
    }),
    "STATUS_UNAVAILABLE",
  );
});

test("VC-16: a configured uri different from the credential's uri is refused", async () => {
  const other = "https://elsewhere.invalid/status-lists/1";
  await expectCode(await listWith({ sub: other }, other), "STATUS_UNAVAILABLE");
});

test("U2: a revoked entry is refused even when other entries are valid", async () => {
  await expectCode(
    await listWith({ entries: [1, 0, 0, 0, 0] }),
    "CREDENTIAL_REVOKED",
  );
});

test("U2: earlier failures win over the status check", async () => {
  const result = await outcome(undefined, fixture, {
    nonce: crypto.randomUUID(),
  });
  expect(result).toEqual({ ok: false, code: "INVALID_SIGNATURE" });
});
