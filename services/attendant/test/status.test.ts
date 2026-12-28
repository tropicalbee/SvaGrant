import { afterEach, expect, test } from "vitest";

import {
  issuerId,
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

async function run(entry?: number | "error") {
  const credential = await mintCredential();
  const h = await makeHarness({ issuer: credential });
  open.push(h);
  if (entry === "error")
    h.setStatusResponse(() =>
      Promise.resolve(new Response("no", { status: 500 })),
    );
  else if (entry !== undefined)
    h.setStatusResponse(
      async () =>
        new Response(await credential.statusToken(entry), {
          status: 200,
          headers: { "content-type": "application/statuslist+jwt" },
        }),
    );
  const challenge = await h.challenge();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: await present(credential, { nonce: challenge.nonce }),
  });
  return { h, response };
}

test("U2: a valid status list gives VERIFIED and fetches only the configured URL", async () => {
  const { h, response } = await run();
  expect(response.json()).toEqual({ result: "VERIFIED" });
  expect(h.statusFetches).toEqual([statusUrl]);
});

test.each([
  ["revoked", 1],
  ["suspended", 2],
  ["unknown", 3],
  ["unreachable", "error"],
] as const)("U2: a %s credential is REJECTED", async (_name, entry) => {
  const { response } = await run(entry);
  expect(response.json()).toEqual({ result: "REJECTED" });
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

test("VC-11_FIX_MINOR_redirected_successful_status_response_is_REJECTED", async () => {
  const credential = await mintCredential();
  const h = await makeHarness({ issuer: credential });
  open.push(h);
  h.setStatusResponse(async () => {
    const response = new Response(await credential.statusToken(), {
      status: 200,
      headers: { "content-type": "application/statuslist+jwt" },
    });
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  });
  const challenge = await h.challenge();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: await present(credential, { nonce: challenge.nonce }),
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(h.statusFetches).toEqual([statusUrl]);
});

test("U2: a credential naming a different status URI is REJECTED and that URI is never fetched", async () => {
  const otherUri = `${issuerId}/status-lists/2`;
  const credential = await mintCredential(undefined, otherUri);
  const h = await makeHarness({ issuer: credential });
  open.push(h);
  const challenge = await h.challenge();
  const response = await h.submit({
    challenge_ref: challenge.challenge_ref,
    presentation: await present(credential, { nonce: challenge.nonce }),
  });
  expect(response.json()).toEqual({ result: "REJECTED" });
  expect(h.statusFetches).not.toContain(otherUri);
  expect(h.statusFetches).toEqual([statusUrl]);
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
