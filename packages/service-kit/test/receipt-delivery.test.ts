import { expect, test } from "vitest";

import { deliverReceipt } from "../src/index.js";

const config = {
  gatewayReceiptUrl: "http://gateway.svagrant.localhost/receipt",
  serviceToken: "sgs_synthetic",
};
const token = "synthetic.receipt.token";

type Outcome = () => Promise<Response>;
const answer =
  (status: number, body = "{}"): Outcome =>
  () =>
    Promise.resolve(new Response(body, { status }));
const error: Outcome = () => Promise.reject(new TypeError("fetch failed"));
const conflict = answer(409, '{"error":{"code":"CONFLICT"}}');

function gateway(outcomes: Outcome[]) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetchImpl: typeof fetch = (url, init) => {
    sent.push({ url: url as string, init: init! });
    const next = outcomes[sent.length - 1];
    // An unexpected extra send fails the count assertion below.
    return next ? next() : answer(200)();
  };
  return { sent, fetchImpl };
}

test.each<[string, Outcome[], boolean, number]>([
  ["200", [answer(200)], true, 1],
  ["a network error, then 200", [error, answer(200)], true, 2],
  ["500, then 200", [answer(500), answer(200)], true, 2],
  ["500, 503, then 200", [answer(500), answer(503), answer(200)], true, 3],
  ["three errors", [error, error, error], false, 3],
  ["a network error, then CONFLICT", [error, conflict], true, 2],
  ["500, 500, then CONFLICT", [answer(500), answer(500), conflict], true, 3],
  ["CONFLICT on the first attempt", [conflict], false, 1],
  [
    "a network error, then another 409 code",
    [error, answer(409, '{"error":{"code":"POLICY_CHANGED"}}')],
    false,
    2,
  ],
  [
    "a network error, then an unreadable 409",
    [error, answer(409, "not json")],
    false,
    2,
  ],
  ["403", [answer(403)], false, 1],
  ["500, then 403", [answer(500), answer(403)], false, 2],
])("ISSUE-057 %s", async (_name, outcomes, delivered, sends) => {
  const { sent, fetchImpl } = gateway(outcomes);
  expect(await deliverReceipt(token, config, fetchImpl)).toBe(delivered);
  expect(sent).toHaveLength(sends);
  for (const request of sent)
    expect(request.init.body).toBe(JSON.stringify({ receipt: token }));
});

test("ISSUE-057 every attempt is the same authenticated POST", async () => {
  const { sent, fetchImpl } = gateway([error, answer(200)]);
  await deliverReceipt(token, config, fetchImpl);
  for (const { url, init } of sent) {
    expect(url).toBe(config.gatewayReceiptUrl);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.headers).toEqual({
      authorization: `Bearer ${config.serviceToken}`,
      "content-type": "application/json",
    });
    expect(init.body).toBe(JSON.stringify({ receipt: token }));
    expect(init.signal).toBeInstanceOf(AbortSignal);
  }
  expect(sent).toHaveLength(2);
});
