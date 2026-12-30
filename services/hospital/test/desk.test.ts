import { randomBytes, randomUUID } from "node:crypto";

import { expect, test } from "vitest";

import { createStaff } from "../src/create-staff.js";
import { upcomingSlots } from "../src/visits.js";
import { makeHarness, now, slots } from "./support.js";

const password = "TEST_PRIVATE_DESK_PASSWORD_19C4";
const reason = "TEST_PRIVATE_DESK_REASON";

async function desk(options: { rateLimit?: boolean } = {}) {
  let current = now;
  const h = await makeHarness({
    now: () => current,
    ...(options.rateLimit === undefined
      ? {}
      : { rateLimit: options.rateLimit }),
  });
  await createStaff(h.memory.repository, "Desk One", password);
  const request = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    token?: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) =>
    h.app.inject({
      method,
      url,
      headers: {
        ...headers,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(payload ? { payload } : {}),
    });
  const signIn = (value = password, name = "Desk One") =>
    request("POST", "/staff/sessions", undefined, {
      staff_name: name,
      password: value,
    });
  async function staffToken() {
    const response = await signIn();
    expect(response.statusCode).toBe(201);
    return response.json<{ token: string }>().token;
  }
  async function practice(calendarRef: string = randomUUID()) {
    const response = await request(
      "POST",
      "/staff/practice-sessions",
      h.token,
      { calendar_ref: calendarRef },
    );
    expect(response.statusCode).toBe(201);
    return response.json<{ token: string }>().token;
  }
  // A person with a saved form asks to be checked at the desk.
  async function arrive(calendarRef?: string, consentSeconds = 86_400) {
    const workflowId = randomUUID();
    const input = await request("POST", "/intents/inputs", h.token, {
      workflow_id: workflowId,
      operation: "book_appointment",
      ...(calendarRef ? { calendar_ref: calendarRef } : {}),
    });
    const inputToken = input.json<{ input_token: string }>().input_token;
    const saved = await request("POST", "/intents", inputToken, {
      department: "general",
      slot: slots[0]!,
      reason,
    });
    expect(saved.statusCode).toBe(200);
    const challenge = await h.challenge({
      workflow_id: workflowId,
      verification_method: "assisted_manual",
      expires_at: new Date(
        current.getTime() + consentSeconds * 1000,
      ).toISOString(),
    });
    const { ticket } = challenge as unknown as { ticket: string };
    return { workflowId, ticket, challenge, inputToken };
  }
  return {
    ...h,
    request,
    signIn,
    staffToken,
    practice,
    arrive,
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}
const decide = (
  h: Awaited<ReturnType<typeof desk>>,
  token: string,
  ticket: string,
  outcome = "VERIFIED",
) => h.request("POST", `/staff/tickets/${ticket}/decision`, token, { outcome });

// Calls to the gateway's receipt route; the form sync is not one.
const delivered = (h: { sent: { url: string }[] }) =>
  h.sent.filter(({ url }) => url.endsWith("/verifications/receipt"));
interface Visit {
  visit_id: string;
  ticket: string | null;
  name: string | null;
  status: string;
  checked_with: string | null;
}
interface Desk {
  waiting: { ticket: string; expires_at: string }[];
  next: Visit | null;
  counts: { waiting: number; booked: number; refused: number };
}

test("H4-STAFF only an assisted challenge gets a ticket, and it lasts as long as the consent up to a day", async () => {
  const h = await desk();
  const plain = await h.challenge({
    expires_at: new Date(now.getTime() + 86_400_000).toISOString(),
  });
  expect(plain).not.toHaveProperty("ticket");
  expect(plain.expires_at).toBe("2026-12-04T00:05:00.000Z");
  const long = await h.arrive(undefined, 200_000);
  expect(long.ticket).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}$/);
  expect(long.challenge.expires_at).toBe("2026-12-05T00:00:00.000Z");
  const short = await h.arrive(undefined, 3600);
  expect(short.challenge.expires_at).toBe("2026-12-04T01:00:00.000Z");
  expect(short.ticket).not.toBe(long.ticket);
});

test("H4-STAFF sign-in fails the same way for a wrong password and an unknown name, and backs off", async () => {
  const h = await desk({ rateLimit: false });
  const answers = [
    await h.signIn("wrong"),
    await h.signIn(password, "Nobody"),
    await h.signIn("wrong"),
    await h.signIn("wrong"),
    // Third failure: the right password now waits too.
    await h.signIn(),
  ];
  for (const response of answers) {
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: { code: "AUTHENTICATION_FAILED", message: "Sign-in failed." },
    });
  }
  h.advance(1000);
  const good = await h.signIn();
  expect(good.statusCode).toBe(201);
  expect(good.headers["cache-control"]).toBe("no-store");
  expect(good.json()).toMatchObject({
    name: "Desk One",
    expires_at: "2026-12-04T08:00:01.000Z",
  });
  expect(h.logs.join("")).not.toContain(password);
  expect(
    (
      await h.request("POST", "/staff/sessions", undefined, {
        staff_name: "Desk One",
        password,
        calendar_ref: randomUUID(),
      })
    ).statusCode,
  ).toBe(422);
});

test("H4-STAFF sign-in is limited to 5 a minute from one address", async () => {
  const h = await desk();
  for (let i = 0; i < 5; i++) await h.signIn("x", "Nobody");
  expect((await h.signIn()).statusCode).toBe(429);
});

test("AUTH a session ends after 15 idle minutes, after 8 hours and on sign-out", async () => {
  const h = await desk();
  const idle = await h.staffToken();
  h.advance(14 * 60_000);
  expect((await h.request("GET", "/staff/visits", idle)).statusCode).toBe(200);
  h.advance(15 * 60_000);
  expect((await h.request("GET", "/staff/desk", idle)).json()).toMatchObject({
    error: { code: "SESSION_ENDED" },
  });

  const long = await h.staffToken();
  for (let i = 0; i < 47; i++) {
    h.advance(10 * 60_000);
    expect((await h.request("GET", "/staff/visits", long)).statusCode).toBe(
      200,
    );
  }
  h.advance(10 * 60_000);
  expect((await h.request("GET", "/staff/desk", long)).statusCode).toBe(401);

  h.advance(60_000);
  const out = await h.staffToken();
  expect(
    (await h.request("DELETE", "/staff/sessions/current", out)).statusCode,
  ).toBe(204);
  expect((await h.request("GET", "/staff/desk", out)).statusCode).toBe(401);
});

test("AUTH no desk route answers without a staff session", async () => {
  const h = await desk({ rateLimit: false });
  const id = randomUUID();
  for (const token of [
    undefined,
    h.token,
    h.officerToken,
    `sgk_${randomBytes(32).toString("base64url")}`,
  ]) {
    for (const [method, url] of [
      ["GET", "/staff/desk"],
      ["GET", "/staff/visits"],
      ["GET", `/staff/visits/${id}`],
      ["GET", `/staff/visits/${id}/reason`],
      ["DELETE", "/staff/sessions/current"],
    ] as const) {
      const response = await h.request(method, url, token);
      expect([url, response.statusCode]).toEqual([url, 401]);
    }
    expect((await decide(h, token ?? "", "AAAA")).statusCode).toBe(401);
  }
  for (const token of [undefined, await h.staffToken(), h.officerToken])
    expect(
      (
        await h.request("POST", "/staff/practice-sessions", token, {
          calendar_ref: randomUUID(),
        })
      ).statusCode,
    ).toBe(401);
});

test("PRIV a practice desk cannot be opened on the shared calendar or with extra fields", async () => {
  const h = await desk();
  for (const payload of [
    { calendar_ref: "00000000-0000-0000-0000-000000000000" },
    { calendar_ref: randomUUID(), name: "x" },
  ])
    expect(
      (await h.request("POST", "/staff/practice-sessions", h.token, payload))
        .statusCode,
    ).toBe(422);
});

test("H4-STAFF a practice desk has four made-up visits, and deciding one sends no receipt", async () => {
  const h = await desk();
  const calendar = randomUUID();
  const token = await h.practice(calendar);
  const view = (await h.request("GET", "/staff/desk", token)).json<Desk>();
  expect(view.counts).toEqual({ waiting: 1, booked: 2, refused: 1 });
  expect(view.waiting).toHaveLength(1);
  const decision = await decide(h, token, view.waiting[0]!.ticket, "REJECTED");
  expect(decision.json()).toEqual({ result: "REJECTED" });
  expect(delivered(h)).toEqual([]);
  expect(h.memory.receipts.size).toBe(0);
  const again = await decide(h, token, view.waiting[0]!.ticket);
  expect(again.statusCode).toBe(409);
  expect(again.json()).toMatchObject({ error: { code: "TICKET_ENDED" } });
  // Opening the desk again adds nothing.
  const second = await h.practice(calendar);
  const after = (await h.request("GET", "/staff/desk", second)).json<Desk>();
  expect(after.counts).toEqual({ waiting: 0, booked: 2, refused: 2 });
});

test("H4-STAFF the desk decides a real ticket once: one assisted receipt, delivered", async () => {
  const h = await desk();
  const person = await h.arrive();
  const token = await h.staffToken();
  const view = (await h.request("GET", "/staff/desk", token)).json<Desk>();
  expect(view.counts).toEqual({ waiting: 1, booked: 0, refused: 0 });
  expect(view.next).toBeNull();
  expect(JSON.stringify(view)).not.toContain(reason);
  const [waiting] = (await h.request("GET", "/staff/visits", token)).json<{
    items: Visit[];
  }>().items;
  expect(waiting).toMatchObject({
    ticket: person.ticket,
    name: null,
    status: "WAITING",
    checked_with: null,
  });

  const [first, second] = await Promise.all([
    decide(h, token, person.ticket),
    decide(h, token, person.ticket),
  ]);
  expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
  expect(delivered(h)).toHaveLength(1);
  expect([...h.memory.receipts.values()]).toMatchObject([
    {
      workflowId: person.workflowId,
      result: "VERIFIED",
      verificationMethod: "assisted_manual",
    },
  ]);
  const visit = (
    await h.request("GET", `/staff/visits/${waiting!.visit_id}`, token)
  ).json<Visit>();
  expect(visit).toMatchObject({
    checked_with: "STAFF",
    status: "CHECKED",
    date_of_birth: null,
  });
  expect(JSON.stringify(visit)).not.toContain(reason);
  const why = await h.request(
    "GET",
    `/staff/visits/${waiting!.visit_id}/reason`,
    token,
  );
  expect(why.json()).toEqual({ reason });
});

test("H4-STAFF a refused ticket shows the visit as refused to the desk and the citizen", async () => {
  const h = await desk();
  const person = await h.arrive();
  const token = await h.staffToken();
  await decide(h, token, person.ticket, "REJECTED");
  const list = (
    await h.request("GET", "/staff/visits?status=refused", token)
  ).json<{ items: Visit[] }>();
  expect(list.items).toHaveLength(1);
  expect(
    (await h.request("GET", "/visits/current", person.inputToken)).json(),
  ).toMatchObject({ status: "NOT_BOOKED" });
});

test("AUTH a desk sees and decides its own calendar only; another's looks unknown", async () => {
  const h = await desk({ rateLimit: false });
  const mine = randomUUID();
  const real = await h.arrive();
  const theirs = await h.arrive(mine);
  const staff = await h.staffToken();
  const practice = await h.practice(randomUUID());

  const staffList = (await h.request("GET", "/staff/visits", staff)).json<{
    items: Visit[];
  }>();
  expect(staffList.items.map((v) => v.ticket)).toEqual([real.ticket]);
  const otherId = staffList.items[0]!.visit_id;
  const unknown = await decide(h, practice, "2222");
  for (const response of [
    await decide(h, practice, real.ticket),
    await decide(h, practice, theirs.ticket),
    await decide(h, staff, theirs.ticket),
  ]) {
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe(unknown.body);
  }
  for (const url of [
    `/staff/visits/${otherId}`,
    `/staff/visits/${otherId}/reason`,
  ])
    expect((await h.request("GET", url, practice)).statusCode).toBe(404);
  expect(delivered(h)).toEqual([]);

  const owner = await h.practice(mine);
  expect((await decide(h, owner, theirs.ticket)).statusCode).toBe(200);
});

test("H4-STAFF an ended ticket is TICKET_ENDED and unknown fields are refused", async () => {
  const h = await desk({ rateLimit: false });
  const person = await h.arrive(undefined, 60);
  h.advance(61_000);
  const token = await h.staffToken();
  expect((await decide(h, token, person.ticket)).statusCode).toBe(409);
  for (const payload of [
    { outcome: "VERIFIED", note: "x" },
    { outcome: "MAYBE" },
    {},
  ])
    expect(
      (
        await h.request(
          "POST",
          `/staff/tickets/${person.ticket}/decision`,
          token,
          payload,
        )
      ).statusCode,
    ).toBe(422);
  for (const url of [
    "/staff/visits?page=2",
    `/staff/visits?q=${"x".repeat(65)}`,
    "/staff/visits?status=other",
    "/staff/desk?calendar_ref=1",
  ])
    expect((await h.request("GET", url, token)).statusCode).toBe(422);
  expect(delivered(h)).toEqual([]);
});

test("H4-STAFF search matches a ticket or a name without case, and pages by cursor", async () => {
  const h = await desk({ rateLimit: false });
  const token = await h.practice();
  const list = async (query: string) =>
    (await h.request("GET", `/staff/visits${query}`, token)).json<{
      items: Visit[];
      next_cursor: string | null;
    }>();
  const all = await list("");
  expect(all.items).toHaveLength(4);
  expect(all.next_cursor).toBeNull();
  expect((await list("?q=sample%20ravi")).items.map((v) => v.name)).toEqual([
    "Sample Ravi",
  ]);
  const ticket = all.items.find((v) => v.ticket)!.ticket!;
  expect((await list(`?q=${ticket.toLowerCase()}`)).items).toHaveLength(1);
  expect((await list("?cursor=3")).items).toHaveLength(1);
  expect((await list("?status=booked")).items).toHaveLength(2);
});

test("a staff account needs a plain name, a long password and a free name", async () => {
  const h = await desk();
  const repository = h.memory.repository;
  await expect(createStaff(repository, "a", "short")).rejects.toThrow("12");
  await expect(createStaff(repository, " a", password)).rejects.toThrow("name");
  await expect(createStaff(repository, "Desk One", password)).rejects.toThrow(
    "taken",
  );
  expect(h.memory.staff.get("Desk One")!.passwordHash).not.toContain(password);
});

test("H4-STAFF a person refused once and asking again is waiting again", async () => {
  const h = await desk();
  const person = await h.arrive();
  const token = await h.staffToken();
  await decide(h, token, person.ticket, "REJECTED");
  const again = (await h.challenge({
    workflow_id: person.workflowId,
    verification_method: "assisted_manual",
    expires_at: new Date(now.getTime() + 7_200_000).toISOString(),
  })) as unknown as { ticket: string };
  const view = (await h.request("GET", "/staff/desk", token)).json<Desk>();
  expect(view.counts).toEqual({ waiting: 1, booked: 0, refused: 0 });
  expect(view.waiting.map((row) => row.ticket)).toEqual([again.ticket]);
});

test("H4-STAFF next is the soonest booked visit that has not passed", async () => {
  const h = await desk({ rateLimit: false });
  const calendar = randomUUID();
  const next = async () =>
    (
      await h.request("GET", "/staff/desk", await h.practice(calendar))
    ).json<Desk>().next;
  expect(await next()).toMatchObject({
    name: "Sample Ravi",
    status: "BOOKED",
  });
  // Past Ravi's time, the second slot made on the first day.
  h.advance(Date.parse(upcomingSlots(now)[1]!) - now.getTime());
  expect(await next()).toMatchObject({ status: "BOOKED", name: null });
  h.advance(10 * 86_400_000);
  expect(await next()).toBeNull();
});

test("AUTH the page's own desk calls do not keep a session alive", async () => {
  const h = await desk({ rateLimit: false });
  const token = await h.staffToken();
  for (let i = 0; i < 89; i++) {
    h.advance(10_000);
    expect((await h.request("GET", "/staff/desk", token)).statusCode).toBe(200);
  }
  h.advance(10_000);
  expect((await h.request("GET", "/staff/desk", token)).json()).toMatchObject({
    error: { code: "SESSION_ENDED" },
  });
});

test("AUTH a repeat the page marks as unattended does not keep a session alive", async () => {
  const h = await desk({ rateLimit: false });
  const token = await h.staffToken();
  const repeat = () =>
    h.request("GET", "/staff/visits", token, undefined, {
      "x-unattended": "1",
    });
  h.advance(10 * 60_000);
  expect((await repeat()).statusCode).toBe(200);
  // Somebody uses it: the 15 minutes start again.
  expect((await h.request("GET", "/staff/visits", token)).statusCode).toBe(200);
  for (let i = 0; i < 29; i++) {
    h.advance(30_000);
    expect((await repeat()).statusCode).toBe(200);
  }
  h.advance(30_000);
  expect((await repeat()).json()).toMatchObject({
    error: { code: "SESSION_ENDED" },
  });
});

test("H4-STAFF an unfinished visit and a ticket that ran out are not shown or counted", async () => {
  const h = await desk({ rateLimit: false });
  const input = await h.request("POST", "/intents/inputs", h.token, {
    workflow_id: randomUUID(),
    operation: "book_appointment",
  });
  await h.request(
    "POST",
    "/intents",
    input.json<{ input_token: string }>().input_token,
    { department: "general", slot: slots[1]!, reason },
  );
  await h.arrive(undefined, 60);
  h.advance(61_000);
  const token = await h.staffToken();
  const list = (await h.request("GET", "/staff/visits", token)).json<{
    items: Visit[];
    counts: Desk["counts"];
  }>();
  expect(list.items).toEqual([]);
  expect(list.counts).toEqual({ waiting: 0, booked: 0, refused: 0 });
  expect(
    (await h.request("GET", "/staff/desk", token)).json<Desk>().counts,
  ).toEqual({ waiting: 0, booked: 0, refused: 0 });
});

test("H4-STAFF the desk's yes makes a visit CHECKED, listed after waiting ones", async () => {
  const h = await desk({ rateLimit: false });
  const token = await h.practice();
  const list = async (query = "") =>
    (await h.request("GET", `/staff/visits${query}`, token)).json<{
      items: Visit[];
      counts: Desk["counts"];
    }>();
  const before = await list();
  expect(before.items.map((v) => v.status)).toEqual([
    "WAITING",
    "BOOKED",
    "BOOKED",
    "REFUSED",
  ]);
  // A lower-case ticket is the same ticket.
  const ticket = before.items[0]!.ticket!;
  expect((await decide(h, token, ticket.toLowerCase())).statusCode).toBe(200);
  const after = await list();
  expect(after.items.map((v) => v.status)).toEqual([
    "CHECKED",
    "BOOKED",
    "BOOKED",
    "REFUSED",
  ]);
  expect(after.items[0]).toMatchObject({ checked_with: "STAFF" });
  // CHECKED still counts as waiting.
  expect(after.counts).toEqual({ waiting: 1, booked: 2, refused: 1 });
  expect((await list("?status=waiting")).items).toHaveLength(1);

  // A waiting visit comes before a checked one, whatever their times.
  const calendar = randomUUID();
  const first = await h.arrive(calendar);
  const second = await h.arrive(calendar);
  const own = await h.practice(calendar);
  await decide(h, own, first.ticket.toLowerCase());
  const mine = (await h.request("GET", "/staff/visits", own)).json<{
    items: Visit[];
  }>().items;
  expect(mine.map((v) => [v.ticket, v.status])).toEqual([
    [second.ticket, "WAITING"],
    [first.ticket, "CHECKED"],
  ]);
});

test("PRIV a sample has a name and a date of birth only when a digital ID gave them", async () => {
  const h = await desk({ rateLimit: false });
  const token = await h.practice();
  const items = (await h.request("GET", "/staff/visits", token)).json<{
    items: Visit[];
  }>().items;
  for (const item of items) {
    const { date_of_birth: born } = (
      await h.request("GET", `/staff/visits/${item.visit_id}`, token)
    ).json<{ date_of_birth: string | null }>();
    const digital = item.checked_with === "DIGITAL_ID";
    expect([item.name !== null, born !== null]).toEqual([digital, digital]);
  }
});

test("H4-STAFF a refused digital ID was checked with nothing", async () => {
  const h = await desk({ rateLimit: false });
  const person = await h.arrive();
  const token = await h.staffToken();
  await decide(h, token, person.ticket, "REJECTED");
  const [receipt] = [...h.memory.receipts.values()];
  delete receipt!.verificationMethod;
  const [visit] = (await h.request("GET", "/staff/visits", token)).json<{
    items: Visit[];
  }>().items;
  expect(visit).toMatchObject({ status: "REFUSED", checked_with: null });
});

const answers =
  (body: unknown, status = 200) =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
const passCheck = (
  h: Awaited<ReturnType<typeof desk>>,
  token: string | undefined,
  payload: object = { pass_code: "7k2m" },
) => h.request("POST", "/staff/passes/check", token, payload);

test("H4-PASS every desk asks the attendant, and passes on the answer and nothing else", async () => {
  const h = await desk({ rateLimit: false });
  for (const [token, valid] of [
    [await h.staffToken(), true],
    [await h.practice(), false],
  ] as const) {
    h.queueGateway(answers({ valid, workflow_id: randomUUID() }));
    const response = await passCheck(h, token);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ valid });
    expect(response.headers["cache-control"]).toBe("no-store");
  }
  const call = h.sent.at(-1)!;
  expect(call.url).toBe("http://attendant.svagrant.localhost/passes/check");
  expect(call.init).toMatchObject({
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${h.checkToken}` },
    body: JSON.stringify({ pass_code: "7k2m" }),
  });
  expect(h.logs.join("").toLowerCase()).not.toContain('7k2m"');
  expect(h.logs.join("")).not.toContain(h.checkToken);
});

test("AUTH a pass check needs a staff session and a strict body, and otherwise asks nobody", async () => {
  const h = await desk({ rateLimit: false });
  for (const token of [undefined, h.token, h.checkToken, h.officerToken])
    expect((await passCheck(h, token)).statusCode).toBe(401);
  const staff = await h.staffToken();
  for (const payload of [
    {},
    { pass_code: "7K2M", visit_id: randomUUID() },
    { pass_code: "x".repeat(17) },
  ])
    expect((await passCheck(h, staff, payload)).statusCode).toBe(422);
  expect(h.sent).toEqual([]);
});

test.each([
  ["cannot be reached", () => Promise.reject(new Error("down"))],
  ["refuses", answers({ valid: true }, 401)],
  ["answers something else", answers({ valid: "yes" })],
])("H4-PASS an attendant that %s is 502", async (_name, outcome) => {
  const h = await desk();
  h.queueGateway(outcome);
  const response = await passCheck(h, await h.staffToken());
  expect(response.statusCode).toBe(502);
  expect(response.json()).toMatchObject({
    error: { code: "PASS_CHECK_UNAVAILABLE" },
  });
});

test("H4-PASS without a check token the hospital cannot check, and asks nobody", async () => {
  const h = await makeHarness({ passCheck: false });
  await createStaff(h.memory.repository, "Desk One", password);
  const { token } = (
    await h.app.inject({
      method: "POST",
      url: "/staff/sessions",
      payload: { staff_name: "Desk One", password },
    })
  ).json<{ token: string }>();
  const response = await h.app.inject({
    method: "POST",
    url: "/staff/passes/check",
    headers: { authorization: `Bearer ${token}` },
    payload: { pass_code: "7K2M" },
  });
  expect(response.statusCode).toBe(502);
  expect(h.sent).toEqual([]);
});

test("H4-PASS pass checks share the sign-in limit, on a practice desk too", async () => {
  const h = await desk();
  const token = await h.practice();
  for (let i = 0; i < 5; i++) {
    h.queueGateway(answers({ valid: false }));
    expect((await passCheck(h, token)).statusCode).toBe(200);
  }
  expect((await passCheck(h, token)).statusCode).toBe(429);
});
