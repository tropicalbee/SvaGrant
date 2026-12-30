import { decodeJwt } from "jose";
import { afterEach, expect, test } from "vitest";

import {
  makeHarness,
  mintCredential,
  nowSeconds,
  present,
  statusUrl,
} from "./support.js";

type Harness = Awaited<ReturnType<typeof makeHarness>>;
const open: Harness[] = [];
afterEach(async () => {
  for (const item of open.splice(0)) await item.app.close();
});

async function run(
  statusResponse?: (
    credential: Awaited<ReturnType<typeof mintCredential>>,
  ) => () => Promise<Response>,
) {
  const credential = await mintCredential();
  const h = await makeHarness({ issuer: credential });
  open.push(h);
  if (statusResponse) h.setStatusResponse(statusResponse(credential));
  const challenge = await h.challenge();
  const presentation = await present(credential, { nonce: challenge.nonce });
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation,
  });
  return { h, challenge, response, credential };
}

const listResponse =
  (token: Promise<string>, type = "application/statuslist+jwt") =>
  async () =>
    new Response(await token, {
      status: 200,
      headers: { "content-type": type },
    });

test("U2: a valid status list gives VERIFIED and fetches only the configured URL", async () => {
  const { h, response } = await run();
  expect(response.json()).toEqual({ result: "VERIFIED" });
  expect(h.statusFetches).toEqual([statusUrl]);
});

test.each([
  ["revoked", 1],
  ["suspended", 2],
  ["unknown", 3],
] as const)(
  "U2: a %s credential is REJECTED with a receipt",
  async (_n, entry) => {
    const { h, response, challenge } = await run((credential) =>
      listResponse(credential.statusToken(entry)),
    );
    expect(response.json()).toEqual({ result: "REJECTED" });
    expect(h.challenges.isConsumed(challenge.nonce)).toBe(true);
    expect(h.sent).toHaveLength(1);
    expect(response.body).not.toContain("TEST_PRIVATE_");
  },
);

test.each([
  [
    "a server error",
    () => () => Promise.resolve(new Response("no", { status: 500 })),
  ],
  ["a network failure", () => () => Promise.reject(new Error("down"))],
  ["a redirect", () => () => Promise.reject(new TypeError("redirect"))],
  [
    "VC-11_FIX_MINOR_a_redirect",
    (c: { statusToken: () => Promise<string> }) => async () => {
      const response = await listResponse(c.statusToken())();
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    },
  ],
  [
    "a wrong content type",
    (c: { statusToken: () => Promise<string> }) =>
      listResponse(c.statusToken(), "application/json"),
  ],
  [
    "an oversize body",
    () => () =>
      Promise.resolve(
        new Response("x".repeat(70000), {
          status: 200,
          headers: { "content-type": "application/statuslist+jwt" },
        }),
      ),
  ],
])(
  "ISSUE-057 U2: %s from the status URL is 503 STATUS_UNAVAILABLE and consumes nothing",
  async (_name, handler) => {
    const { h, response, challenge } = await run(handler);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "STATUS_UNAVAILABLE",
        message: "Credential status is unavailable.",
      },
    });
    expect(h.challenges.isConsumed(challenge.nonce)).toBe(false);
    expect(h.memory.receipts.size).toBe(0);
    expect(h.sent).toHaveLength(0);
  },
);

test.each([
  ["a non-JWT body", () => listResponse(Promise.resolve("not-a-jwt"))],
  [
    "an expired list",
    (c: {
      statusToken: (
        entry: number,
        issuedAt: number,
        expiresAt: number,
      ) => Promise<string>;
    }) => listResponse(c.statusToken(0, nowSeconds - 3600, nowSeconds - 1800)),
  ],
])(
  "U2: %s from the status URL is REJECTED and consumes the challenge",
  async (_name, handler) => {
    const { h, response, challenge } = await run(handler);
    expect(response.json()).toEqual({ result: "REJECTED" });
    expect(h.challenges.isConsumed(challenge.nonce)).toBe(true);
    expect(h.sent).toHaveLength(1);
  },
);

test("VC-05 (service side): a credential whose time has run out is REJECTED for that reason alone", async () => {
  const day = 24 * 60 * 60;
  // The issuer's times: a 30 day lifetime that ended a day ago.
  const iat = nowSeconds - 31 * day;
  async function submitted(exp: number) {
    const credential = await mintCredential(undefined, { iat, exp });
    const h = await makeHarness({ issuer: credential });
    open.push(h);
    const challenge = await h.challenge();
    const response = await h.submit({
      challenge_ref: challenge.challenge_ref,
      presentation: await present(credential, { nonce: challenge.nonce }),
    });
    const { receipt } = JSON.parse(h.sent[0]!.init.body as string) as {
      receipt: string;
    };
    return { h, challenge, response, result: decodeJwt(receipt).result };
  }

  const current = await submitted(nowSeconds + day);
  expect(current.response.json()).toEqual({ result: "VERIFIED" });

  const { h, challenge, response, result } = await submitted(nowSeconds - day);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(result).toBe("REJECTED");
  expect(h.memory.patients.size).toBe(0);
  expect(h.challenges.isConsumed(challenge.nonce)).toBe(true);
});

test("ISSUE-057 VC-08: the same presentation works once the status list is back, and only once", async () => {
  const credential = await mintCredential();
  const h = await makeHarness({ issuer: credential });
  open.push(h);
  h.setStatusResponse(() => Promise.reject(new Error("down")));
  const challenge = await h.challenge();
  const payload = {
    challenge_ref: challenge.challenge_ref,
    presentation: await present(credential, { nonce: challenge.nonce }),
  };
  expect((await h.submit(payload)).statusCode).toBe(503);
  h.setStatusResponse(listResponse(credential.statusToken()));
  const results = await Promise.all([h.submit(payload), h.submit(payload)]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(h.sent).toHaveLength(1);
});

test("U2: an issuer without a configured status URL is REJECTED and nothing is fetched", async () => {
  const credential = await mintCredential();
  const h = await makeHarness({ issuer: credential });
  open.push(h);
  Object.defineProperty(h.config, "statusListUrls", { value: {} });
  const challenge = await h.challenge();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: await present(credential, { nonce: challenge.nonce }),
  });
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(h.statusFetches).toEqual([]);
});

test("U2: a malformed presentation never triggers a status fetch", async () => {
  const credential = await mintCredential();
  const h = await makeHarness({ issuer: credential });
  open.push(h);
  const challenge = await h.challenge();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    // The right nonce, so the refusal comes from the malformed credential.
    presentation: `TEST_PRIVATE_MALFORMED~${(
      await present(credential, { nonce: challenge.nonce })
    )
      .split("~")
      .at(-1)}`,
  });
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(h.statusFetches).toEqual([]);
});

test("ISSUE-051 U2: a list dated one second after the service's clock is VERIFIED", async () => {
  const credential = await mintCredential();
  const h = await makeHarness({ issuer: credential });
  open.push(h);
  h.setStatusResponse(
    async () =>
      new Response(await credential.statusToken(0, nowSeconds + 1), {
        status: 200,
        headers: { "content-type": "application/statuslist+jwt" },
      }),
  );
  const challenge = await h.challenge();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: await present(credential, { nonce: challenge.nonce }),
  });
  expect(response.json()).toEqual({ result: "VERIFIED" });
});
