import { ES256, hasher } from "@owf/crypto";
import { uint8ArrayToBase64Url } from "@sd-jwt/core";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, expect, test } from "vitest";

import { verifyPresentation, type VerifyErrorCode } from "../src/index.js";
import {
  basePresentation,
  bind,
  closeFixtures,
  expected,
  fullName,
  issuedFixture,
  mintedFixture,
  nowSeconds,
  publicKey,
  type CredentialFixture,
} from "./fixtures.js";

let fixture: CredentialFixture;
beforeAll(async () => {
  fixture = await issuedFixture();
});
afterAll(closeFixtures);

async function rejected(
  presentation: string,
  code: VerifyErrorCode,
  config = expected(fixture),
): Promise<void> {
  const result = await verifyPresentation(presentation, config);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result).toEqual({ ok: false, code });
}

async function accepted(
  presentation: string,
  config = expected(fixture),
): Promise<void> {
  const result = await verifyPresentation(presentation, config);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("Expected a valid synthetic presentation");
  expect(Object.keys(result.claims).sort()).toEqual([
    "age_over_18",
    "full_name",
  ]);
  expect(result.claims.full_name === fullName).toBe(true);
  expect(result.claims.age_over_18).toBe(true);
  expect(Object.keys(result.holderJwk).sort()).toEqual([
    "crv",
    "kty",
    "x",
    "y",
  ]);
  expect(result.holderJwk).toEqual(publicKey(fixture.holder.publicKey));
}

test("VC-01: valid issuer signature and holder-bound presentation accepted", async () => {
  await accepted(
    await bind(await basePresentation(fixture), fixture.holder.privateKey),
  );
});

test("VC-02: modified issuer payload rejected with a fresh valid holder binding", async () => {
  const parts = (await basePresentation(fixture)).split("~");
  const jwt = parts[0]!.split(".");
  const payload = decodeJwt(parts[0]!);
  payload.iat = nowSeconds - 1;
  jwt[1] = Buffer.from(JSON.stringify(payload)).toString("base64url");
  parts[0] = jwt.join(".");
  await rejected(
    await bind(parts.join("~"), fixture.holder.privateKey),
    "INVALID_SIGNATURE",
  );
});

test("VC-03: tampered extra disclosure is rejected rather than silently dropped", async () => {
  const parts = (
    await basePresentation(fixture, ["full_name", "age_over_18", "gender"])
  ).split("~");
  let modified = false;
  for (let index = 1; index < parts.length - 1; index += 1) {
    const disclosure = JSON.parse(
      Buffer.from(parts[index]!, "base64url").toString("utf8"),
    ) as [string, string, unknown];
    if (disclosure[1] === "gender") {
      disclosure[2] = "TEST_TAMPERED_GENDER";
      parts[index] = Buffer.from(JSON.stringify(disclosure)).toString(
        "base64url",
      );
      modified = true;
    }
  }
  expect(modified).toBe(true);
  await rejected(
    await bind(parts.join("~"), fixture.holder.privateKey),
    "INVALID_SIGNATURE",
  );
});

test("VC-04: a key registered only under another issuer does not authorize this issuer", async () => {
  const config = expected(fixture);
  config.trustedIssuers = { "https://other.synthetic.test": [fixture.key] };
  await rejected(
    await bind(await basePresentation(fixture), fixture.holder.privateKey),
    "UNTRUSTED_ISSUER",
    config,
  );
});

test("VC-04: a valid issuer signing key outside the configured registry is rejected", async () => {
  const unknown = await mintedFixture({ embedKey: true });
  await rejected(
    await bind(await basePresentation(unknown), unknown.holder.privateKey),
    "UNTRUSTED_ISSUER",
  );
});

test("VC-04: two trusted issuers cannot share signing authority", async () => {
  const other = await mintedFixture();
  const config = expected(fixture);
  config.trustedIssuers = {
    [fixture.issuer]: [fixture.key],
    "https://other.synthetic.test": [other.key],
  };
  await rejected(
    await bind(await basePresentation(other), other.holder.privateKey),
    "UNTRUSTED_ISSUER",
    config,
  );
});

test("VC-04: registry signing key containing private material is rejected", async () => {
  const privateRegistry = await mintedFixture({ privateRegistryKey: true });
  await rejected(
    await bind(
      await basePresentation(privateRegistry),
      privateRegistry.holder.privateKey,
    ),
    "UNTRUSTED_ISSUER",
    expected(privateRegistry),
  );
});

test("VC-02: bad issuer signature with wrong audience remains INVALID_SIGNATURE", async () => {
  const parts = (await basePresentation(fixture)).split("~");
  const jwt = parts[0]!.split(".");
  const payload = decodeJwt(parts[0]!);
  payload.iat = nowSeconds - 1;
  jwt[1] = Buffer.from(JSON.stringify(payload)).toString("base64url");
  parts[0] = jwt.join(".");
  await rejected(
    await bind(parts.join("~"), fixture.holder.privateKey, {
      aud: "urn:svagrant:other-verifier",
    }),
    "INVALID_SIGNATURE",
  );
});

test("VC-06: wrong holder signature with wrong audience remains INVALID_SIGNATURE", async () => {
  const other = await ES256.generateKeyPair();
  await rejected(
    await bind(await basePresentation(fixture), other.privateKey, {
      aud: "urn:svagrant:other-verifier",
    }),
    "INVALID_SIGNATURE",
  );
});

test("VC-05: expired issuer credential rejected while holder proof is fresh", async () => {
  const expired = await issuedFixture(
    new Date((nowSeconds - 31 * 24 * 60 * 60) * 1000),
  );
  await rejected(
    await bind(await basePresentation(expired), expired.holder.privateKey),
    "CREDENTIAL_EXPIRED",
    expected(expired),
  );
});

test("VC-05: a correctly signed credential without exp is rejected", async () => {
  const missing = await mintedFixture({ exp: null });
  await rejected(
    await bind(await basePresentation(missing), missing.holder.privateKey),
    "MALFORMED",
    expected(missing),
  );
});

test("VC-06: key-binding signature from a different holder key rejected", async () => {
  const other = await ES256.generateKeyPair();
  await rejected(
    await bind(await basePresentation(fixture), other.privateKey),
    "INVALID_SIGNATURE",
  );
});

test("VC-07: valid proof for a different verifier audience rejected", async () => {
  await rejected(
    await bind(await basePresentation(fixture), fixture.holder.privateKey, {
      aud: "urn:svagrant:other-verifier",
    }),
    "VERIFIER_MISMATCH",
  );
});

test("VC-07: valid proof for a different request nonce rejected", async () => {
  await rejected(
    await bind(await basePresentation(fixture), fixture.holder.privateKey, {
      nonce: crypto.randomUUID(),
    }),
    "INVALID_SIGNATURE",
  );
});

test("VC-09: missing required disclosed claim rejected", async () => {
  await rejected(
    await bind(
      await basePresentation(fixture, ["full_name"]),
      fixture.holder.privateKey,
    ),
    "CLAIM_NOT_ALLOWED",
  );
});

test("VC-10: extra disclosed claim rejected without returning its value", async () => {
  await rejected(
    await bind(
      await basePresentation(fixture, ["full_name", "age_over_18", "gender"]),
      fixture.holder.privateKey,
    ),
    "CLAIM_NOT_ALLOWED",
  );
});

test("VC-11: malformed presentation shapes become fixed failure results", async () => {
  for (const value of [
    "",
    "random",
    "x~y~z",
    "a.b.c~~d.e.f",
    "not.jwt.signature~not.jwt.signature",
  ]) {
    await rejected(value, "MALFORMED");
  }
});

test("VC-12: holder signature over another presentation hash rejected", async () => {
  const base = await basePresentation(fixture);
  const other = await basePresentation(fixture, ["full_name"]);
  await rejected(
    await bind(base, fixture.holder.privateKey, {
      sd_hash: uint8ArrayToBase64Url(hasher(other, "sha-256")),
    }),
    "INVALID_SIGNATURE",
  );
});

test("VC-12: missing key-binding JWT rejected", async () => {
  await rejected(await basePresentation(fixture), "INVALID_SIGNATURE");
});

test("VC-12: holder proof older than five minutes rejected", async () => {
  await rejected(
    await bind(await basePresentation(fixture), fixture.holder.privateKey, {
      iat: nowSeconds - 600,
    }),
    "INVALID_SIGNATURE",
  );
});

test("VC-12: holder proof exactly five minutes old is within the window", async () => {
  await accepted(
    await bind(await basePresentation(fixture), fixture.holder.privateKey, {
      iat: nowSeconds - 300,
    }),
  );
});

test("VC-12: holder proof dated in the future rejected", async () => {
  await rejected(
    await bind(await basePresentation(fixture), fixture.holder.privateKey, {
      iat: nowSeconds + 600,
    }),
    "INVALID_SIGNATURE",
  );
});

test("VC-11: empty expected audience or nonce cannot disable binding checks", async () => {
  const base = await basePresentation(fixture);
  await rejected(base, "MALFORMED", { ...expected(fixture), nonce: "" });
  await rejected(
    await bind(base, fixture.holder.privateKey, { aud: "" }),
    "MALFORMED",
    { ...expected(fixture), audience: "" },
  );
});

test("VC-11: duplicate required claims and invalid clocks fail closed", async () => {
  const presentation = await bind(
    await basePresentation(fixture),
    fixture.holder.privateKey,
  );
  await rejected(presentation, "MALFORMED", {
    ...expected(fixture),
    requiredClaims: ["full_name", "full_name"],
  });
  await rejected(presentation, "MALFORMED", {
    ...expected(fixture),
    now: new Date(Number.NaN),
  });
});

test("VC-11: credential-supplied status URLs are refused", async () => {
  const status = await mintedFixture({ status: true });
  await rejected(
    await bind(await basePresentation(status), status.holder.privateKey),
    "MALFORMED",
    expected(status),
  );
});

test.each(["private", "metadata"] as const)(
  "VC-06: holder binding with %s fields is rejected",
  async (binding) => {
    const invalid = await mintedFixture({ binding });
    await rejected(
      await bind(await basePresentation(invalid), invalid.holder.privateKey),
      "INVALID_SIGNATURE",
      expected(invalid),
    );
  },
);

test("VC-11: unsupported credential type is rejected", async () => {
  const invalid = await mintedFixture({ vct: "unsupported.identity.v1" });
  await rejected(
    await bind(await basePresentation(invalid), invalid.holder.privateKey),
    "MALFORMED",
    expected(invalid),
  );
});

test("VC-02: issuer algorithm label must be ES256 even with a valid EC signature", async () => {
  const mislabeled = await mintedFixture({ signAlg: "HS256" });
  await rejected(
    await bind(
      await basePresentation(mislabeled),
      mislabeled.holder.privateKey,
    ),
    "INVALID_SIGNATURE",
    expected(mislabeled),
  );
});

test("VC-06: holder algorithm label must be ES256 even with a valid EC signature", async () => {
  await rejected(
    await bind(
      await basePresentation(fixture),
      fixture.holder.privateKey,
      {},
      "HS256",
    ),
    "INVALID_SIGNATURE",
  );
});
