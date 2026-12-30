import { mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ES256 } from "@owf/crypto";
import { decodeJwt, importJWK, SignJWT, type JWK } from "jose";
import { expect, test, vi } from "vitest";

import {
  basePresentation,
  bind,
  expected,
  issuerId,
  now,
  nowSeconds,
  type CredentialFixture,
} from "../../../packages/verifier-core/test/fixtures.js";
import { verifyPresentation } from "../../../packages/verifier-core/src/index.js";
import { buildIssuerApp } from "../../../services/synthetic-issuer/src/app.js";
import {
  parseStatusLists,
  publicStatusUrl,
  statusListFetch,
} from "../status-list.mts";

const local = "http://issuer.svagrant.localhost:3001";

test("LIVE1-02 the exact public status address goes to the local issuer with the same request", async () => {
  const base = vi.fn<typeof fetch>(() => Promise.resolve(new Response()));
  const mapped = statusListFetch(local, base);
  const init: RequestInit = {
    method: "GET",
    redirect: "error",
    headers: { accept: "application/statuslist+jwt" },
    signal: AbortSignal.timeout(5000),
  };
  await mapped(publicStatusUrl, init);
  await mapped(new URL(publicStatusUrl), init);
  for (const call of base.mock.calls) {
    expect(call[0]).toBe(`${local}/status-lists/1`);
    expect(call[1]).toBe(init);
  }
  expect(base).toHaveBeenCalledTimes(2);
});

test.each([
  `${publicStatusUrl}0`,
  `${publicStatusUrl}/extra`,
  "https://issuer.synthetic.test.example/status-lists/1",
  "https://other.synthetic.test/status-lists/1",
  "http://issuer.synthetic.test/status-lists/1",
  "https://issuer.synthetic.test/status-lists/2",
  `${publicStatusUrl}?a=1`,
  "http://gateway.svagrant.localhost:3000/api/v1/verifications/receipt",
])("LIVE1-02 %s reaches fetch unchanged", async (address) => {
  const base = vi.fn<typeof fetch>(() => Promise.resolve(new Response()));
  const init: RequestInit = { method: "POST" };
  await statusListFetch(local, base)(address, init);
  expect(base.mock.calls).toEqual([[address, init]]);
});

test.each([
  "http://localhost:3001",
  "https://127.0.0.1:3001",
  "http://issuer.svagrant.localhost",
])("LIVE1-03 local issuer address %s is accepted", (address) => {
  expect(() => statusListFetch(address)).not.toThrow();
});

test("H2-START an https issuer address on another host is accepted", () => {
  expect(() => statusListFetch("https://issuer.example.com")).not.toThrow();
});

test.each([
  undefined,
  "",
  "not a url",
  "https://issuer.synthetic.test",
  "http://issuer.example.com:3001",
  "http://localhost.example.com",
  "http://127.0.0.1.example.com",
  "http://notlocalhost",
  "ftp://localhost",
])("LIVE1-03 non-local issuer address %s is refused", (address) => {
  expect(() => statusListFetch(address)).toThrow(
    "Invalid issuer address for the status list",
  );
});

test.each([
  "{",
  "[]",
  "null",
  '{"a":1}',
  '{"a":"http://issuer.example.com/s"}',
  '{"a":"ftp://localhost/s"}',
  '{"a":"https://user@issuer.synthetic.test/s"}',
  '{"a":"https://:pw@issuer.synthetic.test/s"}',
  '{"a":"https://issuer.synthetic.test/s?x=1"}',
  '{"a":"https://issuer.synthetic.test/s#x"}',
])("LIVE1-03 status list setting %s is refused", (value) => {
  expect(() => parseStatusLists(value)).toThrow("Invalid status list setting");
});

async function issue(
  app: Awaited<ReturnType<typeof buildIssuerApp>>,
  offerSecret: string,
) {
  const holder = await ES256.generateKeyPair();
  const offer = await app.inject({
    method: "POST",
    url: "/offers",
    headers: { authorization: `Bearer ${offerSecret}` },
    payload: { profile_id: "meera", holder_ref: "a".repeat(64) },
  });
  const token = await app.inject({
    method: "POST",
    url: "/token",
    payload: {
      grant_type: "urn:ietf:params:oauth:grant-type:pre-authorized_code",
      "pre-authorized_code": offer.json<{ pre_authorized_code: string }>()
        .pre_authorized_code,
    },
  });
  const grant = token.json<{ access_token: string; c_nonce: string }>();
  const proof = await new SignJWT({
    aud: issuerId,
    nonce: grant.c_nonce,
    iat: nowSeconds,
  })
    .setProtectedHeader({
      typ: "openid4vci-proof+jwt",
      alg: "ES256",
      jwk: holder.publicKey,
    })
    .sign(await importJWK(holder.privateKey, "ES256"));
  const response = await app.inject({
    method: "POST",
    url: "/credentials",
    headers: { authorization: `Bearer ${grant.access_token}` },
    payload: { proof: { proof_type: "jwt", jwt: proof } },
  });
  expect(response.statusCode).toBe(200);
  return {
    holder,
    credential: response.json<{ credential: string }>().credential,
  };
}

test("LIVE1-04 a credential verifies with the list fetched through the helper, and is refused without it or once revoked", async () => {
  const scratch = resolve(
    fileURLToPath(new URL("../../../", import.meta.url)),
    ".scratch",
  );
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, "LIVE1-ISSUER-"));
  const secret = "LIVE1-test-secret-" + "x".repeat(32);
  const app = await buildIssuerApp({
    keyDirectory: join(directory, "keys"),
    statusFile: join(directory, "status.json"),
    offerSecret: secret,
    adminSecret: secret,
    clock: () => now,
    profilesFile: fileURLToPath(
      new URL("../../../fixtures/identities.test.json", import.meta.url),
    ),
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const issued = await issue(app, secret);
    const jwks = await app.inject({ url: "/.well-known/jwks.json" });
    const lists = parseStatusLists(
      JSON.stringify({ [issuerId]: publicStatusUrl }),
    );
    const viaHelper = statusListFetch(address);
    const list = async () => {
      const response = await viaHelper(lists[issuerId]!, {
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    const fixture: CredentialFixture = {
      ...issued,
      key: jwks.json<{ keys: JWK[] }>().keys[0]!,
      issuer: issuerId,
      statusList: { uri: publicStatusUrl, token: await list() },
    };
    const presentation = await bind(
      await basePresentation(fixture),
      fixture.holder.privateKey,
    );
    expect(
      await verifyPresentation(presentation, expected(fixture)),
    ).toMatchObject({ ok: true });
    expect(
      await verifyPresentation(presentation, {
        ...expected(fixture),
        statusList: { uri: publicStatusUrl, token: "" },
      }),
    ).toEqual({ ok: false, code: "STATUS_UNAVAILABLE" });

    // With no list configured there is no address to read, so no token either.
    const none = parseStatusLists(undefined);
    expect(none[issuerId]).toBeUndefined();
    expect(
      await verifyPresentation(presentation, {
        ...expected(fixture),
        statusList: { uri: none[issuerId] ?? "", token: "" },
      }),
    ).toEqual({ ok: false, code: "STATUS_UNAVAILABLE" });

    const status = decodeJwt(issued.credential.split("~")[0]!).status as {
      status_list: { idx: number };
    };
    const revoked = await app.inject({
      method: "POST",
      url: `/admin/credentials/${status.status_list.idx}/status`,
      headers: { authorization: `Bearer ${secret}` },
      payload: { status: "revoked" },
    });
    expect(revoked.statusCode).toBe(200);
    fixture.statusList.token = await list();
    expect(await verifyPresentation(presentation, expected(fixture))).toEqual({
      ok: false,
      code: "CREDENTIAL_REVOKED",
    });
  } finally {
    await app.close();
  }
});
