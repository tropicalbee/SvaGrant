// The scripted demo's answers, driven by the page's own session and booking.
import { WalletStore } from "@svagrant/wallet-core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { BOOK } from "@/api/gateway";
import { createSession } from "@/api/session";
import { createBooking } from "@/booking/app";

import { createServer } from "./server";

vi.mock("@svagrant/wallet-core", () => import("./wallet-core"));

const ORIGIN = "http://page.test";
const MINUTE = 60_000;
let time = 0;
const network = vi.fn();

function memory() {
  const kept = new Map<string, string>();
  return {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
}

beforeEach(() => {
  time = Date.parse("2030-01-07T06:00:00Z");
  vi.stubGlobal("sessionStorage", memory());
  vi.stubGlobal("fetch", network);
});

afterEach(() => {
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

// One open page. The same storage again is the page after a reload.
function open(storage = memory()) {
  const sent: string[] = [];
  const desk: string[] = [];
  const server = createServer({
    storage,
    now: () => time,
    desk: (workflow) => desk.push(workflow),
  });
  const session = createSession({
    fetch: (input, init) => {
      sent.push(input as string);
      return server(input, init);
    },
    origin: ORIGIN,
    storage,
    openStore: (databaseName) => new WalletStore({ databaseName }),
    now: () => time,
  });
  const booking = createBooking(
    session,
    async (ms) => void (time += ms),
    async () => {},
  );
  async function look(id: string) {
    const found = await booking.visit(id);
    if (!found.owner) throw new Error("not the owner");
    return found;
  }
  return { storage, sent, desk, server, session, booking, look };
}

type Page = ReturnType<typeof open>;
type Question = "permission" | "form" | "who" | "confirm";

const password = (page: Page) => page.session.practicePassword("meera")!;
const wait = () => void (time += 2000);

async function signedIn() {
  const page = open();
  await page.session.startPractice();
  await page.session.signIn("meera", password(page));
  return page;
}

const answers = {
  async permission(page: Page, id: string) {
    const { grant } = await page.look(id);
    await page.booking.allow(grant.grant_id, id, BOOK);
  },
  async form(page: Page, id: string) {
    const { token, slots } = await page.booking.form(id);
    await page.booking.hospital.send(token, {
      department: "cardiology",
      slot: slots[0],
      reason: "Chest pain",
    });
  },
  async who(page: Page, id: string) {
    const { consent } = await page.look(id);
    await page.booking.wallet.share(consent!, "demo-hospital");
  },
  async confirm(page: Page, id: string) {
    const { op } = await page.look(id);
    await page.booking.gateway.approveOperation(op.operation_ref);
  },
};
const order: Question[] = ["permission", "form", "who", "confirm"];

// Answers every question before this one, and waits for it.
async function upTo(question: Question) {
  const page = await signedIn();
  const id = await page.booking.book();
  wait();
  for (const step of order) {
    if (step === question) break;
    await answers[step](page, id);
    wait();
  }
  return { page, id };
}

async function booked() {
  const { page, id } = await upTo("confirm");
  await answers.confirm(page, id);
  wait();
  return { page, id };
}

const bookings = (page: Page) => page.booking.gateway.bookings();

test("the whole visit asks each question in order and books", async () => {
  const page = await signedIn();
  const id = await page.booking.book();
  const screens: string[] = [];
  const see = async () => screens.push((await page.look(id)).screen);
  await see();
  for (const step of order) {
    wait();
    await see();
    await answers[step](page, id);
    await see();
  }
  wait();
  await see();
  expect(screens).toEqual([
    "working",
    "permission",
    "form",
    "form",
    "working",
    "who",
    "confirm",
    "confirm",
    "booking",
    "booked",
  ]);
  const done = await page.look(id);
  expect(done.visit?.name).toBe("Cardiology (heart)");
  expect(done.grant.status).toBe("CONSUMED");
  expect(await page.booking.wallet.claims()).toEqual({
    full_name: "Meera Raman",
    date_of_birth: "1964-05-12",
  });
  expect(await page.booking.reason(id)).toBe("Chest pain");
  const events = (await page.booking.gateway.activity()).map(
    (item) => item.event_type,
  );
  expect(events).toEqual([
    "GRANT_CONSUMED",
    "OPERATION_AUTHORIZED",
    "VERIFICATION_SUCCEEDED",
    "CONSENT_APPROVED",
    "CONSENT_REQUESTED",
    "DELEGATION_APPROVED",
    "DELEGATION_REQUESTED",
    "WORKFLOW_CREATED",
  ]);
});

test.each(order)("a no at %s books nothing", async (question) => {
  const { page, id } = await upTo(question);
  if (question === "who")
    await page.booking.refuse((await page.look(id)).consent!);
  else await page.booking.stopVisit(id);
  time += 5 * MINUTE;
  expect((await page.look(id)).screen).toBe("stopped");
  expect(await bookings(page)).toEqual([]);
});

test("nothing is booked before the last yes, and once after it", async () => {
  const { page, id } = await upTo("confirm");
  time += 10 * MINUTE;
  expect((await page.look(id)).screen).toBe("confirm");
  expect(await bookings(page)).toEqual([]);
  await page.session.reauth(password(page));
  await answers.confirm(page, id);
  wait();
  expect((await page.look(id)).screen).toBe("booked");
  await expect(answers.confirm(page, id)).rejects.toThrow("CONFLICT");
  time += 10 * MINUTE;
  expect(await bookings(page)).toHaveLength(1);
});

test("the permission runs out after 15 minutes", async () => {
  const { page, id } = await upTo("confirm");
  const { grant } = await page.look(id);
  time = Date.parse(grant.expires_at) - 1;
  expect((await page.look(id)).screen).toBe("confirm");
  time += 1;
  expect((await page.look(id)).screen).toBe("expired");
  await page.session.reauth(password(page));
  await expect(answers.confirm(page, id)).rejects.toThrow("CONFLICT");
  wait();
  expect(await bookings(page)).toEqual([]);
});

test("a permission nobody answered in time cannot be given", async () => {
  const { page, id } = await upTo("permission");
  const { grant } = await page.look(id);
  time += 15 * MINUTE;
  await page.session.reauth(password(page));
  await expect(
    page.booking.gateway.approveGrant(grant.grant_id),
  ).rejects.toThrow("CONFLICT");
});

test("a permission that is taken back books nothing", async () => {
  const { page, id } = await upTo("confirm");
  const { grant } = await page.look(id);
  await page.booking.gateway.revokeGrant(grant.grant_id);
  wait();
  expect((await page.look(id)).screen).toBe("stopped");
  await expect(answers.confirm(page, id)).rejects.toThrow("CONFLICT");
  expect(await bookings(page)).toEqual([]);
});

test("a yes needs a password typed in the last 5 minutes", async () => {
  const { page, id } = await upTo("confirm");
  time += 6 * MINUTE;
  await expect(answers.confirm(page, id)).rejects.toThrow("REAUTH_REQUIRED");
});

test.each(order)("a reload lands on the question %s", async (question) => {
  const { page, id } = await upTo(question);
  const before = await page.look(id);
  const again = open(page.storage);
  const after = await again.look(id);
  expect(after.screen).toBe(before.screen);
  expect(after.consent).toEqual(before.consent);
  await answers[question](again, id);
});

test.each(["not json", "{}", '{"visits":1,"events":[]}', "null"])(
  "stored content %s is a fresh start",
  async (stored) => {
    const page = await signedIn();
    await page.booking.book();
    page.storage.setItem("svagrant-scripted", stored);
    const again = open(page.storage);
    expect(await again.booking.gateway.workflows()).toEqual([]);
  },
);

test("a wrong password is refused", async () => {
  const page = await signedIn();
  await expect(page.session.reauth("wrong")).rejects.toThrow(
    "AUTHENTICATION_FAILED",
  );
  await expect(page.session.signIn("meera", "wrong")).rejects.toThrow(
    "AUTHENTICATION_FAILED",
  );
});

test("the sign-in route gives no token for a wrong password", async () => {
  const { server } = open();
  const answer = await server(`${ORIGIN}/svc/wallet/v1/sessions`, {
    method: "POST",
    body: JSON.stringify({ profileId: "meera", password: "wrong" }),
  });
  expect(answer.status).toBe(401);
  expect(await answer.json()).toEqual({ error: "AUTHENTICATION_FAILED" });
});

test("sharing that is stopped sends nothing, also after a reload", async () => {
  const { page, id } = await upTo("who");
  await page.booking.wallet.stopSharing();
  const again = open(page.storage);
  const { consent, stopped } = await again.look(id);
  expect(stopped).toBe(true);
  await expect(
    again.booking.wallet.share(consent!, "demo-hospital"),
  ).rejects.toThrow("SHARING_LOCKED");
  expect(
    again.sent.filter((url) => /decision|presentations/.test(url)),
  ).toEqual([]);
  await expect(again.booking.wallet.startSharing("wrong")).rejects.toThrow(
    "AUTHENTICATION_FAILED",
  );
  expect(await again.booking.wallet.sharingStopped()).toBe(true);
  await again.booking.wallet.startSharing(password(again));
  await again.booking.wallet.share(consent!, "demo-hospital");
  expect((await again.look(id)).screen).toBe("confirm");
});

test("a booked visit can be cancelled", async () => {
  const { page, id } = await booked();
  expect((await page.look(id)).screen).toBe("booked");
  await page.booking.cancelVisit(id);
  expect((await page.look(id)).screen).toBe("cancelled");
  expect((await bookings(page))[0].cancelled_at).toBeTruthy();
  await expect(page.booking.gateway.cancel(id)).rejects.toThrow("CONFLICT");
});

test("the hospital desk is answered by saying so, and only once", async () => {
  const { page, id } = await upTo("who");
  const { consent } = await page.look(id);
  await page.booking.gateway.chooseDesk(consent!.request_id);
  expect(page.desk).toEqual([]);
  expect((await page.look(id)).screen).toBe("who");
  expect(page.desk).toEqual([id]);
  expect((await page.look(id)).screen).toBe("who");
  expect(page.desk).toEqual([id]);
});

test("a path that is not known answers 404", async () => {
  const { server, storage } = await signedIn();
  const { csrf } = JSON.parse(storage.getItem("svagrant-scripted")!) as {
    csrf: string;
  };
  for (const url of [
    `${ORIGIN}/svc/gateway/api/v1/citizen/practice-desk`,
    `${ORIGIN}/elsewhere`,
  ]) {
    const answer = await server(url, {
      method: "POST",
      headers: { "X-CSRF-Token": csrf },
    });
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ error: { code: "NOT_FOUND" } });
  }
});

test("without a session nothing personal is answered", async () => {
  const page = await signedIn();
  await page.booking.book();
  for (const service of [
    "gateway/api/v1/citizen/workflows",
    "wallet/v1/consents/pending",
    "hospital/visits/current",
    "runner/runs/run-visit-1",
  ]) {
    const answer = await page.server(`${ORIGIN}/svc/${service}`, {
      headers: { authorization: "Bearer guess", "X-CSRF-Token": "guess" },
    });
    expect(answer.status).toBe(401);
  }
});
