import { randomUUID } from "node:crypto";

import { expect, test } from "vitest";

import { departments, upcomingSlots } from "../src/visits.js";
import { makeHarness, now, slots } from "./support.js";

type Harness = Awaited<ReturnType<typeof makeHarness>>;

async function form(
  h: Harness,
  extra: { calendar_ref?: string; mode?: "write" | "read" } = {},
  workflowId = randomUUID(),
) {
  const response = await h.app.inject({
    method: "POST",
    url: "/intents/inputs",
    headers: h.bearer,
    payload: {
      workflow_id: workflowId,
      operation: "book_appointment",
      ...extra,
    },
  });
  expect(response.statusCode).toBe(200);
  const headers = {
    authorization: `Bearer ${response.json<{ input_token: string }>().input_token}`,
  };
  return {
    workflowId,
    headers,
    get: (url: string) => h.app.inject({ method: "GET", url, headers }),
    submit: (payload: object) =>
      h.app.inject({ method: "POST", url: "/intents", headers, payload }),
  };
}
const choice = { department: "cardiology", slot: slots[0]! };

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

test("H3-GUEST slots are five weekdays from tomorrow in India time", () => {
  // Friday 20:00 UTC is already Saturday in India, so tomorrow is Sunday.
  const made = upcomingSlots(new Date("2026-12-04T20:00:00Z"));
  expect(made).toHaveLength(20);
  expect(made.slice(0, 4)).toEqual([
    "2026-12-07T04:00:00Z",
    "2026-12-07T04:30:00Z",
    "2026-12-07T05:30:00Z",
    "2026-12-07T06:00:00Z",
  ]);
  expect(made.at(-1)).toBe("2026-12-11T06:00:00Z");
});

test("H3-GUEST with no configured slots the list is made at request time, with the departments", async () => {
  const h = await makeHarness({ slots: [] });
  const person = await form(h);
  const body = (await person.get("/intents/slots")).json<object>();
  expect(body).toEqual({ slots: upcomingSlots(now), departments });
  expect(departments.map(({ name }) => name)).toEqual([
    "Cardiology (heart)",
    "Orthopaedics (bones)",
    "General medicine",
    "Eye clinic",
    "Ear, nose and throat",
  ]);
  const saved = await person.submit({
    department: "eye",
    slot: upcomingSlots(now)[0],
  });
  expect(saved.statusCode).toBe(200);
});

test("H3-GUEST a department or field that is not on the list is 422", async () => {
  const h = await makeHarness();
  const person = await form(h);
  for (const payload of [
    { ...choice, department: "Cardiology" },
    { ...choice, extra: "x" },
    { ...choice, slot: "2030-01-01T00:00:00Z" },
  ])
    expect((await person.submit(payload)).statusCode).toBe(422);
  expect(h.memory.intents.size).toBe(0);
  const unknownField = await h.app.inject({
    method: "POST",
    url: "/intents/inputs",
    headers: h.bearer,
    payload: {
      workflow_id: randomUUID(),
      operation: "book_appointment",
      calendar: randomUUID(),
    },
  });
  expect(unknownField.statusCode).toBe(422);
});

test("H3-GUEST two calendars never block each other; one calendar holds a slot once", async () => {
  const h = await makeHarness();
  const mine = randomUUID();
  const first = await form(h, { calendar_ref: mine });
  expect((await first.submit(choice)).statusCode).toBe(200);
  expect(await book(h, first.workflowId)).toBe("SUCCEEDED");

  const same = await form(h, { calendar_ref: mine });
  expect(
    (await same.get("/intents/slots")).json<{ slots: string[] }>().slots,
  ).toEqual([slots[1]]);
  const refused = await same.submit(choice);
  expect(refused.statusCode).toBe(409);

  for (const calendar of [{ calendar_ref: randomUUID() }, {}]) {
    const other = await form(h, calendar);
    expect(
      (await other.get("/intents/slots")).json<{ slots: string[] }>().slots,
    ).toEqual(slots);
    expect((await other.submit(choice)).statusCode).toBe(200);
    expect(await book(h, other.workflowId)).toBe("SUCCEEDED");
  }
});

test("AUTH a read token reads the visit and cannot write it, also after the booking", async () => {
  const h = await makeHarness();
  const writer = await form(h);
  const reader = await form(h, { mode: "read" }, writer.workflowId);
  expect((await reader.get("/visits/current")).statusCode).toBe(404);
  const denied = await reader.submit(choice);
  expect(denied.statusCode).toBe(403);
  expect(h.memory.intents.size).toBe(0);

  await writer.submit(choice);
  const asked = await reader.get("/visits/current");
  expect(asked.json()).toEqual({ ...choice, status: "ASKED" });
  expect(asked.headers["cache-control"]).toBe("no-store");
  await book(h, writer.workflowId);
  expect((await reader.get("/visits/current")).json()).toEqual({
    ...choice,
    status: "BOOKED",
  });
  expect((await reader.get("/intents/current")).statusCode).toBe(200);
  expect((await reader.get("/intents/slots")).statusCode).toBe(200);
  expect((await reader.submit(choice)).statusCode).toBe(403);
});

test("H3-GUEST a visit is only the token's own, and a refused one is NOT_BOOKED", async () => {
  const h = await makeHarness();
  const first = await form(h);
  await first.submit(choice);
  const other = await form(h);
  expect((await other.get("/visits/current")).statusCode).toBe(404);
  const wrong = await h.app.inject({
    method: "GET",
    url: "/visits/current",
    headers: { authorization: `Bearer sgi_${"A".repeat(43)}` },
  });
  expect(wrong.statusCode).toBe(401);
  await h.memory.repository.recordReceipt({
    receiptRef: randomUUID(),
    serviceSubjectRef: randomUUID(),
    workflowId: first.workflowId,
    operation: "book_appointment",
    result: "REJECTED",
  });
  expect((await first.get("/visits/current")).json()).toEqual({
    ...choice,
    status: "NOT_BOOKED",
  });
});

test("H3-LIMITS the citizen's read route is limited; the gateway's form route is not", async () => {
  const h = await makeHarness();
  let person = await form(h);
  for (let i = 0; i < 70; i++) person = await form(h);
  for (let i = 0; i < 60; i++)
    expect((await person.get("/intents/slots")).statusCode).toBe(200);
  const refused = await person.get("/intents/slots");
  expect(refused.statusCode).toBe(429);
  expect(refused.headers["retry-after"]).toBeDefined();
});

test("H3-GUEST a time that has passed is neither offered nor accepted, also when listed", async () => {
  const past = "2026-12-01T09:00:00Z";
  const h = await makeHarness({ slots: [past, slots[0]!] });
  const person = await form(h);
  expect(
    (await person.get("/intents/slots")).json<{ slots: string[] }>().slots,
  ).toEqual([slots[0]]);
  expect((await person.submit({ ...choice, slot: past })).statusCode).toBe(422);
  expect(h.memory.intents.size).toBe(0);
});

test("H3-GUEST when every listed time has passed the hospital makes its own", async () => {
  const h = await makeHarness({ slots: ["2026-12-01T09:00:00Z"] });
  const person = await form(h);
  expect(
    (await person.get("/intents/slots")).json<{ slots: string[] }>().slots,
  ).toEqual(upcomingSlots(now));
  const saved = await person.submit({ ...choice, slot: upcomingSlots(now)[0] });
  expect(saved.statusCode).toBe(200);
});

test("H3-GUEST a chosen time that passed before the booking is not booked", async () => {
  let current = now;
  const h = await makeHarness({ now: () => current });
  const receipt = await h.seedReceipt();
  const person = await form(
    h,
    {},
    receipt.workflowId as `${string}-${string}-${string}-${string}-${string}`,
  );
  expect((await person.submit(choice)).statusCode).toBe(200);
  current = new Date(slots[0]!);
  const { jwt } = await h.authorization(receipt, {
    issuedAt: current.getTime() / 1000,
  });
  expect((await h.execute(jwt)).json()).toEqual({
    status: "FAILED",
    code: "SLOT_UNAVAILABLE",
  });
});

test("H3-GUEST a failed booking is over once a new form is in: asked again, then booked", async () => {
  let current = now;
  const h = await makeHarness({ now: () => current });
  const late = await form(h);
  await late.submit(choice);
  const first = await form(h);
  await first.submit(choice);
  expect(await book(h, first.workflowId)).toBe("SUCCEEDED");
  expect(await book(h, late.workflowId)).toBe("FAILED");
  const status = async () =>
    (await late.get("/visits/current")).json<{ status: string }>().status;
  expect(await status()).toBe("NOT_BOOKED");
  current = new Date(current.getTime() + 1000);
  expect((await late.submit({ ...choice, slot: slots[1] })).statusCode).toBe(
    200,
  );
  expect(await status()).toBe("ASKED");
  expect(await book(h, late.workflowId)).toBe("SUCCEEDED");
  expect(await status()).toBe("BOOKED");
});
