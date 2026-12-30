import { randomUUID } from "node:crypto";

import { decodeJwt } from "jose";
import { afterEach, expect, test } from "vitest";

import { InvalidIntentError } from "../src/repository.js";
import { makeHarness, now, sha256, slots } from "./support.js";

type Harness = Awaited<ReturnType<typeof makeHarness>>;
interface IntentResult {
  intent_ref: string;
  intent_version: number;
}
function sentBody(body: RequestInit["body"]): Record<string, unknown> {
  if (typeof body !== "string") throw new Error("Expected a JSON request body");
  return JSON.parse(body) as Record<string, unknown>;
}
const opened: Harness[] = [];
async function harness() {
  const h = await makeHarness();
  opened.push(h);
  return h;
}
afterEach(async () => {
  for (const h of opened.splice(0)) await h.app.close();
});
const fields = {
  department: "cardiology",
  slot: slots[0]!,
  reason: "TEST_PRIVATE_REASON_REVIEW",
};
async function input(h: Harness, workflowId: string = randomUUID()) {
  const response = await h.app.inject({
    method: "POST",
    url: "/intents/inputs",
    headers: { authorization: `Bearer ${h.token}` },
    payload: { workflow_id: workflowId, operation: "book_appointment" },
  });
  expect(response.statusCode).toBe(200);
  const body = response.json<{ input_token: string; expires_at: string }>();
  return {
    workflowId,
    token: body.input_token,
    headers: { authorization: `Bearer ${body.input_token}` },
    expiresAt: body.expires_at,
  };
}
async function submit(
  h: Harness,
  headers: Record<string, string>,
  body = fields,
) {
  return h.app.inject({
    method: "POST",
    url: "/intents",
    headers,
    payload: body,
  });
}

// ISSUE-020: keep the full privacy flow within an explicit laptop-safe timeout.
test("PRIV-04_private_params_absent_from_outputs", async () => {
  const h = await harness();
  const binding = await input(h);
  expect(binding.token).toMatch(/^sgi_[A-Za-z0-9_-]{43}$/);
  expect(new Date(binding.expiresAt).getTime() - now.getTime()).toBe(900000);
  expect([...h.memory.inputs.keys()]).toEqual([sha256(binding.token)]);
  const saved = await submit(h, binding.headers);
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({ ...fields, intent_version: 1 });
  const current = await h.app.inject({
    method: "GET",
    url: "/intents/current",
    headers: binding.headers,
  });
  expect(current.json()).toEqual(saved.json());
  const syncs = h.sent.filter((r) => r.url.endsWith("/services/intents"));
  expect(syncs).toHaveLength(1);
  expect(sentBody(syncs[0]!.init.body)).toEqual({
    workflow_id: binding.workflowId,
    operation: "book_appointment",
    intent_ref: saved.json<IntentResult>().intent_ref,
    intent_version: 1,
  });
  expect(syncs[0]!.init.redirect).toBe("error");
  const challenge = await h.challenge({
    workflow_id: binding.workflowId,
    verification_method: "assisted_manual",
  });
  expect(
    (
      await h.officerComplete({
        challenge_ref: challenge.challenge_ref,
        outcome: "VERIFIED",
      })
    ).statusCode,
  ).toBe(200);
  const receiptCall = h.sent.find((row) =>
    row.url.endsWith("/verifications/receipt"),
  );
  expect(receiptCall).toBeDefined();
  const receipt = sentBody(receiptCall!.init.body).receipt;
  if (typeof receipt !== "string") throw new Error("Expected a signed receipt");
  const outputs =
    JSON.stringify(h.sent) +
    h.logs.join("") +
    JSON.stringify(decodeJwt(receipt));
  for (const marker of [
    fields.department,
    fields.reason,
    fields.slot,
    binding.token,
  ])
    expect(outputs).not.toContain(marker);
  expect(saved.headers["cache-control"]).toBe("no-store");
}, 20000);

test("AUTH-13_identical_submission_reuses_version_and_changed_content_appends", async () => {
  const h = await harness();
  const binding = await input(h);
  const first = (await submit(h, binding.headers)).json<IntentResult>();
  expect((await submit(h, binding.headers)).json()).toEqual(first);
  expect(h.sent).toHaveLength(1);
  const next = await submit(h, binding.headers, { ...fields, slot: slots[1]! });
  expect(next.json()).toMatchObject({
    intent_ref: first.intent_ref,
    intent_version: 2,
    slot: slots[1],
  });
  expect(h.memory.intents.get(`${first.intent_ref}:1`)!.slot).toBe(slots[0]);
  expect(h.memory.intents.size).toBe(2);
});

test("AUTH-13_failed_sync_then_identical_retry_reuses_immutable_row", async () => {
  const h = await harness();
  const binding = await input(h);
  h.setGatewayStatus(500);
  expect((await submit(h, binding.headers)).statusCode).toBe(502);
  expect(
    (
      await h.app.inject({
        method: "GET",
        url: "/intents/current",
        headers: binding.headers,
      })
    ).statusCode,
  ).toBe(404);
  h.setGatewayStatus(200);
  const retried = await submit(h, binding.headers);
  expect(retried.statusCode).toBe(200);
  expect(retried.json<IntentResult>().intent_version).toBe(1);
  expect(h.memory.intents.size).toBe(1);
});

test("AUTH-13_failed_sync_then_changed_content_syncs_versions_in_order", async () => {
  const h = await harness();
  const binding = await input(h);
  h.setGatewayStatus(500);
  expect((await submit(h, binding.headers)).statusCode).toBe(502);
  h.setGatewayStatus(200);
  const next = await submit(h, binding.headers, {
    ...fields,
    reason: "TEST_PRIVATE_REASON_CHANGED",
  });
  expect(next.statusCode).toBe(200);
  expect(h.sent.map((r) => sentBody(r.init.body).intent_version)).toEqual([
    1, 1, 2,
  ]);
  expect(next.json<IntentResult>().intent_version).toBe(2);
  const current = await h.app.inject({
    method: "GET",
    url: "/intents/current",
    headers: binding.headers,
  });
  expect(current.json()).toEqual(next.json());
  expect(h.memory.intents.size).toBe(2);
});

test("ISSUE-056 AUTH-13_stale_authorization_fails_and_books_nothing", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const stale = await h.authorization(receipt);
  const binding = await input(h, receipt.workflowId);
  expect((await submit(h, binding.headers, fields)).statusCode).toBe(200);
  const refused = await h.execute(stale.jwt);
  expect(refused.statusCode).toBe(200);
  expect(refused.json()).toEqual({
    status: "FAILED",
    code: "PRIVATE_REFERENCE_INVALID",
  });
  expect(h.memory.operations.size).toBe(0);
  expect(h.memory.repository.bookings()).toBe(0);
  const fresh = await h.authorization(receipt);
  expect((await h.execute(fresh.jwt)).json<{ status: string }>().status).toBe(
    "SUCCEEDED",
  );
});

test.each([
  { intent_ref: null, intent_version: null },
  { intent_ref: randomUUID(), intent_version: 1 },
  { intent_version: 999 },
])(
  "ISSUE-056 AUTH-13_authorization_without_matching_intent_fails_and_stores_nothing %j",
  async (claims) => {
    const h = await harness();
    const receipt = await h.seedReceipt();
    const authorization = await h.authorization(receipt, { claims });
    const response = await h.execute(authorization.jwt);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "FAILED",
      code: "PRIVATE_REFERENCE_INVALID",
    });
    expect(h.memory.repository.bookings()).toBe(0);
    expect(h.memory.operations.size).toBe(0);
  },
);

test("ISSUE-056 AUTH-13_unsynced_private_form_fails_and_stores_nothing", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const authorization = await h.authorization(receipt);
  for (const row of h.memory.intents.values()) row.syncedAt = null;
  const response = await h.execute(authorization.jwt);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    status: "FAILED",
    code: "PRIVATE_REFERENCE_INVALID",
  });
  expect(h.memory.operations.size).toBe(0);
});

test("ISSUE-056 AUTH-13_form_replaced_inside_the_booking_fails_and_stores_nothing", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const authorization = await h.authorization(receipt);
  h.memory.repository.book = () => Promise.reject(new InvalidIntentError());
  const response = await h.execute(authorization.jwt);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    status: "FAILED",
    code: "PRIVATE_REFERENCE_INVALID",
  });
  expect(h.memory.operations.size).toBe(0);
});

test("ISSUE-056 AUTH-05_stored_booking_wins_over_a_missing_private_form", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const first = await h.authorization(receipt);
  const booked = await h.execute(first.jwt);
  const again = await h.authorization(receipt, {
    claims: {
      idempotency_key: first.idempotencyKey,
      intent_ref: null,
      intent_version: null,
    },
  });
  expect((await h.execute(again.jwt)).json()).toEqual(booked.json());
});

test("AUTH-13_intent_of_another_workflow_refused", async () => {
  const h = await harness();
  const first = await h.seedReceipt(),
    second = await h.seedReceipt();
  const other = await h.memory.repository.latestIntent(first.workflowId);
  const authorization = await h.authorization(second, {
    claims: { intent_ref: other!.intentRef, intent_version: other!.version },
  });
  expect((await h.execute(authorization.jwt)).statusCode).toBe(403);
  expect(h.memory.repository.bookings()).toBe(0);
});

test("AUTH-13_booking_uses_selected_slot_and_locks_changes", async () => {
  const h = await harness();
  const receipt = await h.seedReceipt();
  const binding = await input(h, receipt.workflowId);
  expect(
    (await submit(h, binding.headers, { ...fields, slot: slots[1]! }))
      .statusCode,
  ).toBe(200);
  const auth = await h.authorization(receipt);
  const booked = await h.execute(auth.jwt);
  expect(booked.json<{ status: string }>().status).toBe("SUCCEEDED");
  expect([...h.memory.slotOwners.keys()]).toEqual([slots[1]]);
  const changed = await submit(h, binding.headers, fields);
  expect(changed.statusCode).toBe(409);
  expect((await h.execute(auth.jwt)).json()).toEqual(booked.json());
  const status = await h.app.inject({
    method: "GET",
    url: `/operations/status?idempotency_key=${auth.idempotencyKey}`,
    headers: { authorization: `Bearer ${h.token}` },
  });
  for (const out of [booked.body, status.body, h.logs.join("")])
    for (const marker of [fields.department, fields.reason, slots[1]!])
      expect(out).not.toContain(marker);
});

test("AUTH-12_SLOT_unavailable_at_submit_and_booking_and_replay", async () => {
  const h = await harness();
  const first = await h.seedReceipt(),
    second = await h.seedReceipt();
  const a = await h.authorization(first),
    b = await h.authorization(second);
  const results = await Promise.all([h.execute(a.jwt), h.execute(b.jwt)]);
  expect(
    results.map((r) => r.json<{ status: string }>().status).sort(),
  ).toEqual(["FAILED", "SUCCEEDED"]);
  const loser =
    results[0].json<{ status: string }>().status === "FAILED" ? a : b;
  expect((await h.execute(loser.jwt)).json()).toEqual({
    status: "FAILED",
    code: "SLOT_UNAVAILABLE",
  });
  expect(h.memory.repository.bookings()).toBe(1);
  const third = await input(h);
  const unavailable = await submit(h, third.headers);
  expect(unavailable.statusCode).toBe(409);
  expect(unavailable.json<{ error: { code: string } }>().error.code).toBe(
    "SLOT_UNAVAILABLE",
  );
  const available = await h.app.inject({
    method: "GET",
    url: "/intents/slots",
    headers: third.headers,
  });
  expect(available.json<{ slots: string[] }>().slots).toEqual([slots[1]]);
});

test("AGENT-08_new_slot_after_slot_unavailable", async () => {
  const h = await harness();
  const first = await h.seedReceipt(),
    second = await h.seedReceipt();
  expect(
    (await h.execute((await h.authorization(first)).jwt)).json<{
      status: string;
    }>().status,
  ).toBe("SUCCEEDED");
  const failed = await h.authorization(second);
  expect((await h.execute(failed.jwt)).json()).toEqual({
    status: "FAILED",
    code: "SLOT_UNAVAILABLE",
  });
  const prior = await h.memory.repository.latestIntent(second.workflowId);
  expect(prior!.lockedAt).toBeNull();
  const binding = await input(h, second.workflowId);
  const changed = await submit(h, binding.headers, {
    ...fields,
    slot: slots[1]!,
  });
  expect(changed.statusCode).toBe(200);
  expect(changed.json<IntentResult>().intent_version).toBe(prior!.version + 1);
  const fresh = await h.authorization(second);
  expect((await h.execute(fresh.jwt)).json<{ status: string }>().status).toBe(
    "SUCCEEDED",
  );
  expect([...h.memory.slotOwners.keys()].sort()).toEqual([...slots].sort());
  expect((await h.execute(failed.jwt)).json()).toEqual({
    status: "FAILED",
    code: "SLOT_UNAVAILABLE",
  });
});

test("AUTH-10_INTENT_wrong_token_and_expiry", async () => {
  const h = await harness();
  const binding = await input(h);
  const expired = await input(h);
  h.memory.inputs.get(sha256(expired.token))!.expiresAt = new Date(
    now.getTime() - 1,
  );
  for (const token of [
    undefined,
    h.token,
    h.serviceToken,
    h.officerToken,
    expired.token,
    "sgi_" + "z".repeat(43),
  ]) {
    for (const [method, url] of [
      ["GET", "/intents/slots"],
      ["GET", "/intents/current"],
      ["POST", "/intents"],
    ] as const) {
      const result = await h.app.inject({
        method,
        url,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(method === "POST" ? { payload: fields } : {}),
      });
      expect(result.statusCode).toBe(401);
    }
  }
  expect((await submit(h, binding.headers)).statusCode).toBe(200);
  const another = await input(h);
  expect(
    (
      await h.app.inject({
        method: "GET",
        url: "/intents/current",
        headers: another.headers,
      })
    ).statusCode,
  ).toBe(404);
  const separate = await submit(h, another.headers, {
    ...fields,
    department: "orthopaedics",
    slot: slots[1]!,
  });
  expect(separate.statusCode).toBe(200);
  const own = await h.app.inject({
    method: "GET",
    url: "/intents/current",
    headers: binding.headers,
  });
  expect(own.json()).toMatchObject(fields);
  expect(own.json<IntentResult>().intent_ref).not.toBe(
    separate.json<IntentResult>().intent_ref,
  );
});

// ISSUE-059: the registered form link is opened in a browser

test.each([
  [undefined, "http://localhost:5173/#/visits"],
  ["https://app.synthetic.test", "https://app.synthetic.test/#/visits"],
])(
  "ISSUE-059 PRIV-04_get_intents_redirects_to_the_page_and_carries_nothing_%s",
  async (pageUrl, location) => {
    const h = await makeHarness({ pageUrl });
    opened.push(h);
    const response = await h.app.inject({
      method: "GET",
      url: "/intents?token=TEST_PRIVATE_QUERY&next=https://foreign.test",
      headers: { authorization: "Bearer TEST_PRIVATE_HEADER" },
    });
    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe(location);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.body).toBe("");
    expect(h.sent).toHaveLength(0);
    expect(h.logs.join("")).not.toContain("TEST_PRIVATE_");
  },
);

test("ISSUE-059 AUTH-01_posting_an_intent_still_needs_the_input_token", async () => {
  const h = await harness();
  const response = await submit(h, {});
  expect(response.statusCode).toBe(401);
});
