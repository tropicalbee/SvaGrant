import { randomUUID } from "node:crypto";

import { expect, test } from "vitest";

import { makeHarness, slots } from "./support.js";

type Harness = Awaited<ReturnType<typeof makeHarness>>;
const choice = { department: "cardiology", slot: slots[0]! };

async function form(h: Harness, extra: { calendar_ref?: string } = {}) {
  const workflowId = randomUUID();
  const issued = await h.app.inject({
    method: "POST",
    url: "/intents/inputs",
    headers: h.bearer,
    payload: {
      workflow_id: workflowId,
      operation: "book_appointment",
      ...extra,
    },
  });
  const headers = {
    authorization: `Bearer ${issued.json<{ input_token: string }>().input_token}`,
  };
  return {
    workflowId,
    headers,
    get: (url: string) => h.app.inject({ method: "GET", url, headers }),
    submit: (payload: object = choice) =>
      h.app.inject({ method: "POST", url: "/intents", headers, payload }),
  };
}

async function book(h: Harness, workflowId: string) {
  const receipt = {
    receiptRef: randomUUID(),
    serviceSubjectRef: randomUUID(),
    workflowId,
    operation: "book_appointment",
    result: "VERIFIED" as const,
  };
  await h.memory.repository.recordReceipt(receipt);
  const { jwt } = await h.authorization(receipt);
  return (await h.execute(jwt)).json<{ status: string }>().status;
}

async function booked(h: Harness, extra: { calendar_ref?: string } = {}) {
  const person = await form(h, extra);
  expect((await person.submit()).statusCode).toBe(200);
  expect(await book(h, person.workflowId)).toBe("SUCCEEDED");
  return person;
}

const cancel = (h: Harness, workflowId: string, headers: object = h.bearer) =>
  h.app.inject({
    method: "POST",
    url: "/visits/cancel",
    headers: headers as Record<string, string>,
    payload: { workflow_id: workflowId },
  });

test("AUTH cancelling frees the time for someone else and stays cancelled", async () => {
  const h = await makeHarness();
  const mine = await booked(h);
  const answer = await cancel(h, mine.workflowId);
  expect(answer.statusCode).toBe(200);
  expect(answer.json()).toEqual({ status: "CANCELLED" });
  expect(answer.headers["cache-control"]).toBe("no-store");
  expect((await mine.get("/visits/current")).json()).toEqual({
    ...choice,
    status: "CANCELLED",
  });
  expect((await cancel(h, mine.workflowId)).statusCode).toBe(200);
  await booked(h);
  // A repeat leaves the new owner of the time alone.
  expect((await cancel(h, mine.workflowId)).statusCode).toBe(200);
  expect(h.memory.repository.bookings()).toBe(1);
});

test("AUTH only the gateway cancels, never the visit's own form token", async () => {
  const h = await makeHarness();
  const mine = await booked(h);
  for (const headers of [{}, mine.headers])
    expect((await cancel(h, mine.workflowId, headers)).statusCode).toBe(401);
  expect(h.memory.repository.bookings()).toBe(1);
});

test("AUTH a workflow without a booking is 404 and nothing else is touched", async () => {
  const h = await makeHarness();
  const mine = await booked(h);
  const asked = await form(h);
  await asked.submit({ ...choice, slot: slots[1]! });
  for (const workflowId of [asked.workflowId, randomUUID()])
    expect((await cancel(h, workflowId)).statusCode).toBe(404);
  expect(h.memory.repository.bookings()).toBe(1);
  expect((await cancel(h, mine.workflowId)).statusCode).toBe(200);
});

test("AUTH a visit whose time has passed is not cancelled, a cancelled one stays so", async () => {
  let at = new Date("2026-12-04T00:00:00Z");
  const h = await makeHarness({ now: () => at });
  const kept = await booked(h);
  at = new Date(slots[0]!);
  const refused = await cancel(h, kept.workflowId);
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toMatchObject({ error: { code: "CONFLICT" } });
  expect(h.memory.repository.bookings()).toBe(1);

  at = new Date("2026-12-04T00:00:00Z");
  expect((await cancel(h, kept.workflowId)).statusCode).toBe(200);
  at = new Date(slots[0]!);
  expect((await cancel(h, kept.workflowId)).statusCode).toBe(200);
});

test("AUTH a cancelled workflow books nothing again, also with its time free", async () => {
  const h = await makeHarness();
  const mine = await booked(h);
  await cancel(h, mine.workflowId);
  expect(await book(h, mine.workflowId)).toBe("FAILED");
  expect(h.memory.repository.bookings()).toBe(0);
});

test("H3-GUEST a cancel frees the time in the visit's own calendar only", async () => {
  const h = await makeHarness();
  const [first, second] = [randomUUID(), randomUUID()];
  const mine = await booked(h, { calendar_ref: first });
  await booked(h, { calendar_ref: second });
  await cancel(h, mine.workflowId);
  const free = async (calendar_ref: string) =>
    (await (await form(h, { calendar_ref })).get("/intents/slots")).json<{
      slots: string[];
    }>().slots;
  expect(await free(first)).toEqual(slots);
  expect(await free(second)).toEqual([slots[1]]);
});

test("H4-STAFF a cancelled visit stands under all only and is never next", async () => {
  const h = await makeHarness();
  const calendar = randomUUID();
  const session = await h.app.inject({
    method: "POST",
    url: "/staff/practice-sessions",
    headers: h.bearer,
    payload: { calendar_ref: calendar },
  });
  const desk = {
    authorization: `Bearer ${session.json<{ token: string }>().token}`,
  };
  const get = async <T>(url: string) =>
    (await h.app.inject({ method: "GET", url, headers: desk })).json<T>();
  type Counts = { waiting: number; booked: number; refused: number };
  type List = {
    items: { department: string; status: string; visit_id: string }[];
    counts: Counts;
  };
  const before = (await get<List>("/staff/visits")).counts;
  const mine = await booked(h, { calendar_ref: calendar });
  await cancel(h, mine.workflowId);

  const all = await get<List>("/staff/visits");
  const [visit] = all.items.filter((item) => item.status === "CANCELLED");
  expect(visit).toBeDefined();
  expect(all.counts).toEqual(before);
  for (const status of ["waiting", "booked", "refused"]) {
    const some = await get<List>(`/staff/visits?status=${status}`);
    expect(some.items.map((item) => item.visit_id)).not.toContain(
      visit!.visit_id,
    );
  }
  const view = await get<{ next: { visit_id: string } | null }>("/staff/desk");
  expect(view.next?.visit_id).not.toBe(visit!.visit_id);
  expect(await get(`/staff/visits/${visit!.visit_id}`)).toMatchObject({
    status: "CANCELLED",
  });
});
