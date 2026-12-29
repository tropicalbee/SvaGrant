// The visit after the hospital refused the time, over a stand-in session.
import { expect, test } from "vitest";

import type { Session } from "@/api/session";
import { LiveError } from "@/live/http";

import { createBooking } from "./app";

function setup() {
  const posted: string[] = [];
  const server = { status: "NOT_BOOKED", intent: "Chest pain" };
  const session = {
    epoch: () => 0,
    now: () => Date.parse("2030-01-01T10:00:00Z"),
    gateway: async (path: string, body?: object) => {
      if (body) posted.push(path);
      if (path.endsWith("/workflows/w"))
        return {
          workflow_id: "w",
          subject_ref: "s",
          operations: [
            { operation: "book_appointment", state: "READY_FOR_EXECUTION" },
          ],
        };
      if (path.includes("/delegations"))
        return {
          items: [
            {
              workflow_id: "w",
              operation: "book_appointment",
              status: "ACTIVE",
              issued_at: "2030-01-01T10:00:00Z",
            },
          ],
        };
      return { input_token: "t", ticket: "k" };
    },
    withToken: async (service: string, path: string) => {
      if (service === "runner") posted.push(path);
      if (path === "/intents/current") {
        if (["NOT_FOUND", "INTERNAL_ERROR"].includes(server.intent))
          throw new LiveError(server.intent);
        return { reason: server.intent };
      }
      if (path === "/visits/current")
        return {
          department: "cardiology",
          slot: "2030-01-03T04:30:00Z",
          status: server.status,
        };
      return { slots: [], departments: [] };
    },
  } as unknown as Session;
  const booking = createBooking(
    session,
    async () => {},
    async () => {},
  );
  return { booking, server, posted };
}

test("a refused time is read again, so that the new form shows", async () => {
  const { booking, server } = setup();
  expect((await booking.facts("w"))?.status).toBe("NOT_BOOKED");
  server.status = "ASKED";
  expect((await booking.facts("w"))?.status).toBe("ASKED");
  server.status = "BOOKED";
  expect((await booking.facts("w"))?.status).toBe("BOOKED");
  server.status = "ASKED";
  expect((await booking.facts("w"))?.status).toBe("BOOKED");
});

test("a reason that cannot be read is not an empty one", async () => {
  const { booking, server } = setup();
  expect(await booking.reason("w")).toBe("Chest pain");
  server.intent = "NOT_FOUND";
  expect(await booking.reason("w")).toBe("");
  server.intent = "INTERNAL_ERROR";
  await expect(booking.reason("w")).rejects.toThrow();
});

test("the form shows and no agent run is asked for", async () => {
  const { booking, posted } = setup();
  expect((await booking.visit("w")).screen).toBe("form");
  await new Promise((done) => setTimeout(done, 0));
  expect(posted).toEqual(["/api/v1/citizen/workflows/w/intent-input"]);
});

test("a run already going is not taken to a finished visit", async () => {
  const session = {
    epoch: () => 0,
    now: () => 0,
    gateway: async (path: string) =>
      path.includes("/workflows")
        ? {
            items: [
              {
                workflow_id: "old",
                subject_ref: "s",
                state: "PARTIALLY_COMPLETED",
              },
              { workflow_id: "new", subject_ref: "s", state: "ACTIVE" },
            ],
          }
        : { ticket: "k" },
    withToken: async () => {
      throw new LiveError("RUN_ACTIVE");
    },
  } as unknown as Session;
  const booking = createBooking(
    session,
    async () => {},
    async () => {},
  );
  expect(await booking.book()).toBe("new");
});

// Branches at the service, with what the booking list says of each.
function sent(owner = true) {
  const reads = { bookings: 0 };
  const posted: string[] = [];
  const server = {
    broken: false,
    // Newest first, as the gateway gives them. The order is not relied on.
    states: [
      ["2030-01-01T09:00:00Z", "FAILED"],
      ["2030-01-01T09:30:00Z", "UNKNOWN"],
    ],
  };
  const operation = owner ? "book_appointment" : "issue_attendant_pass";
  const workflows = ["w", "x"].map((id) => ({
    workflow_id: id,
    ...(owner ? { subject_ref: "s" } : {}),
    operations: [{ operation, state: "EXECUTING" }],
  }));
  const session = {
    epoch: () => 0,
    now: () => Date.parse("2030-01-01T10:00:00Z"),
    gateway: async (path: string, body?: object) => {
      if (body) posted.push(path);
      if (path.includes("/bookings")) {
        reads.bookings += 1;
        if (server.broken) throw new LiveError("INTERNAL_ERROR");
        return {
          items: workflows.flatMap(({ workflow_id }) =>
            server.states.map(([created_at, state]) => ({
              workflow_id,
              operation,
              state,
              created_at,
            })),
          ),
        };
      }
      if (path.includes("/workflows?")) return { items: workflows };
      if (path.endsWith("/workflows/w")) return workflows[0];
      if (path.includes("/delegations"))
        return {
          items: workflows.map(({ workflow_id }) => ({
            workflow_id,
            operation,
            status: "ACTIVE",
            issued_at: "2030-01-01T08:00:00Z",
          })),
        };
      return { input_token: "t", ticket: "k" };
    },
    withToken: async (service: string, path: string) => {
      if (path === "/visits/current")
        return { department: "c", slot: "s", status: "ASKED" };
      if (service === "runner") return { run_id: "r", run_token: "t" };
      return { slots: [], departments: [] };
    },
  } as unknown as Session;
  const booking = createBooking(
    session,
    async () => {},
    async () => {},
  );
  return { booking, server, reads, posted };
}

test.each([true, false])(
  "the newest booking being unanswered is not running (owner %s)",
  async (owner) => {
    const { booking, server, posted } = sent(owner);
    expect((await booking.visit("w")).screen).toBe("unsure");
    // The agent is still asked to settle it.
    await new Promise((done) => setTimeout(done, 0));
    expect(posted).toContain("/api/v1/citizen/run-tickets");
    server.states = [
      ["2030-01-01T09:00:00Z", "UNKNOWN"],
      ["2030-01-01T09:30:00Z", "IN_PROGRESS"],
    ];
    expect((await booking.visit("w")).screen).toBe("booking");
  },
);

test("the booking list is read once for a round of visits", async () => {
  const { booking, reads } = sent();
  const found = await booking.home();
  expect(found.visits.map((item) => item.screen)).toEqual(["unsure", "unsure"]);
  expect(reads.bookings).toBe(1);
  await booking.home();
  expect(reads.bookings).toBe(2);
});

test("a booking list that cannot be read takes nothing back", async () => {
  const { booking, server } = sent();
  server.broken = true;
  expect((await booking.visit("w")).screen).toBe("booking");
  server.broken = false;
  expect((await booking.visit("w")).screen).toBe("unsure");
  server.broken = true;
  expect((await booking.visit("w")).screen).toBe("unsure");
});

test.each([
  ["another visit waiting", "ACTIVE", true],
  ["another visit whose time also ran out", "EXPIRED", false],
])("after time ran out: %s", async (_name, status, another) => {
  const workflows = ["w", "x"].map((id) => ({
    workflow_id: id,
    subject_ref: "s",
    operations: [
      {
        operation: "book_appointment",
        state: id === "w" ? "EXPIRED" : "AWAITING_CONSENT",
      },
    ],
  }));
  const session = {
    epoch: () => 0,
    now: () => 0,
    gateway: async (path: string) => {
      if (path.includes("/workflows?")) return { items: workflows };
      if (path.endsWith("/workflows/w")) return workflows[0];
      return {
        items: [{ workflow_id: "x", operation: "book_appointment", status }],
      };
    },
  } as unknown as Session;
  const booking = createBooking(
    session,
    async () => {},
    async () => {},
  );
  expect(await booking.visit("w")).toMatchObject({
    screen: "expired",
    another,
  });
});

test("a pass carries the day its booking was made", async () => {
  const session = {
    epoch: () => 0,
    now: () => 0,
    gateway: async (path: string) => {
      if (path.includes("/bookings"))
        return {
          items: [
            {
              workflow_id: "w",
              operation: "issue_attendant_pass",
              state: "SUCCEEDED",
              created_at: "2029-12-29T10:00:00Z",
              pass_code: "7K2M",
            },
          ],
        };
      if (path.endsWith("/workflows/w"))
        return {
          workflow_id: "w",
          operations: [
            { operation: "issue_attendant_pass", state: "COMPLETED" },
          ],
        };
      return { items: [] };
    },
  } as unknown as Session;
  const booking = createBooking(
    session,
    async () => {},
    async () => {},
  );
  expect(await booking.visit("w")).toMatchObject({
    passCode: "7K2M",
    passAt: "2029-12-29T10:00:00Z",
  });
});
