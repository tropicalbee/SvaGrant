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
            {
              operation: "book_appointment",
              operation_ref: "r",
              state: "READY_FOR_EXECUTION",
            },
          ],
        };
      if (path.includes("/delegations"))
        return {
          items: [
            {
              workflow_id: "w",
              operation: "book_appointment",
              operation_ref: "r",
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

test.each([
  [true, "APPROVED", "who"],
  [false, "APPROVED", "share"],
  // Arrived: the request is no longer listed.
  [true, undefined, "working"],
  // Still listed as not answered: nothing was approved.
  [true, "PENDING", "working"],
])(
  "approved details that did not arrive are asked for again (owner %s, %s)",
  async (owner, status, screen) => {
    const posted: string[] = [];
    const operation = owner ? "book_appointment" : "issue_attendant_pass";
    const session = {
      epoch: () => 0,
      now: () => 0,
      gateway: async (path: string, body?: object) => {
        if (body) posted.push(path);
        if (path.endsWith("/workflows/w"))
          return {
            workflow_id: "w",
            ...(owner ? { subject_ref: "s" } : {}),
            operations: [
              { operation, operation_ref: "r", state: "AWAITING_VERIFICATION" },
            ],
          };
        if (path.includes("/delegations"))
          return {
            items: [
              {
                workflow_id: "w",
                operation,
                operation_ref: "r",
                status: "ACTIVE",
                issued_at: "2030-01-01T10:00:00Z",
              },
            ],
          };
        return { input_token: "t", ticket: "k" };
      },
      wallet: async () => ({
        items: status ? [{ workflow_id: "w", status }] : [],
      }),
      asPerson: async () => false,
      withToken: async (_service: string, path: string) =>
        path === "/visits/current"
          ? { department: "c", slot: "s", status: "ASKED" }
          : { slots: [], departments: [] },
    } as unknown as Session;
    const booking = createBooking(
      session,
      async () => {},
      async () => {},
    );
    const found = await booking.visit("w");
    expect(found.screen).toBe(screen);
    expect(found.consent?.status).toBe(
      screen === "working" ? undefined : status,
    );
    await new Promise((done) => setTimeout(done, 0));
    // The agent is not asked while the next step is the person's.
    expect(posted.includes("/api/v1/citizen/run-tickets")).toBe(
      screen === "working",
    );
  },
);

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
    operations: [{ operation, operation_ref: id, state: "EXECUTING" }],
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
            operation_ref: workflow_id,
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
        operation_ref: id,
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
        items: [{ workflow_id: "x", operation_ref: "x", status }],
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

test.each([
  ["APPROVED", "who", "share"],
  ["PENDING", "working", "working"],
])(
  "the list asks again for approved details that did not arrive (%s)",
  async (status, mine, theirs) => {
    let reads = 0;
    const workflows = [
      ["a", "book_appointment"],
      ["b", "book_appointment"],
      ["c", "issue_attendant_pass"],
    ].map(([workflow_id, operation]) => ({
      workflow_id,
      ...(operation === "book_appointment" ? { subject_ref: "s" } : {}),
      operations: [
        {
          operation,
          operation_ref: workflow_id,
          state: "AWAITING_VERIFICATION",
        },
      ],
    }));
    const session = {
      epoch: () => 0,
      now: () => 0,
      gateway: async (path: string) => {
        if (path.includes("/workflows?")) return { items: workflows };
        if (path.includes("/delegations"))
          return {
            items: workflows.map(({ workflow_id, operations }) => ({
              workflow_id,
              operation: operations[0].operation,
              operation_ref: workflow_id,
              status: "ACTIVE",
              issued_at: "2030-01-01T10:00:00Z",
            })),
          };
        return { input_token: "t" };
      },
      wallet: async () => {
        reads += 1;
        return {
          items: workflows.map(({ workflow_id }) => ({ workflow_id, status })),
        };
      },
      withToken: async (_service: string, path: string) =>
        path === "/visits/current"
          ? { department: "c", slot: "s", status: "ASKED" }
          : { slots: [], departments: [] },
    } as unknown as Session;
    const booking = createBooking(
      session,
      async () => {},
      async () => {},
    );
    const found = await booking.home();
    expect(found.visits.map((item) => item.screen)).toEqual([
      mine,
      mine,
      theirs,
    ]);
    expect(reads).toBe(1);
  },
);

test.each([
  // Ended meanwhile: the no stands, with nothing left to end.
  ["demo-hospital", "CANCELLED", "ok"],
  ["demo-hospital", "AWAITING_CONSENT", "CONFLICT"],
  ["demo-attendant", "CANCELLED", "ok"],
  ["demo-attendant", "AWAITING_CONSENT", "CONFLICT"],
])("no to %s when the branch is %s: %s", async (service_id, state, result) => {
  const operation =
    service_id === "demo-hospital"
      ? "book_appointment"
      : "issue_attendant_pass";
  const session = {
    epoch: () => 0,
    now: () => 0,
    wallet: async () => ({}),
    gateway: async (_path: string, body?: object) => {
      if (body) throw new LiveError("CONFLICT");
      return {
        workflow_id: "w",
        operations: [{ operation, operation_ref: "op", state }],
      };
    },
  } as unknown as Session;
  const said = createBooking(session).refuse({
    request_id: "c",
    workflow_id: "w",
    service_id,
  } as never);
  if (result === "ok") await expect(said).resolves.toBe(false);
  else await expect(said).rejects.toThrow(result);
});

// She said no to the first link and accepted a second: the gateway lists the
// live branch first, and each grant names its own branch.
function asked() {
  let runs = 0;
  const server = {
    branch: "new",
    grants: [] as { operation_ref: string; status: string }[],
  };
  const operation = "issue_attendant_pass";
  const session = {
    epoch: () => 0,
    now: () => 0,
    gateway: async (path: string) => {
      if (path.endsWith("/run-tickets")) runs += 1;
      if (path.endsWith("/workflows/w"))
        return {
          workflow_id: "w",
          operations: [
            { operation, operation_ref: server.branch, state: "ACTIVE" },
            { operation, operation_ref: "old", state: "CANCELLED" },
          ],
        };
      if (path.includes("/delegations"))
        return {
          items: [
            { operation_ref: "old", status: "CANCELLED" },
            ...server.grants,
          ].map((grant) => ({
            ...grant,
            workflow_id: "w",
            operation,
            issued_at: "2030-01-01T10:00:00Z",
          })),
        };
      return { ticket: "k" };
    },
    withToken: async () => ({ run_id: "r", run_token: "t" }),
  } as unknown as Session;
  const booking = createBooking(
    session,
    async () => {},
    async () => {},
  );
  const screen = async () => {
    const found = await booking.visit("w");
    await new Promise((done) => setTimeout(done, 0));
    return found.screen;
  };
  return { server, screen, runs: () => runs };
}

test("a new branch is not judged by the refused one's grant", async () => {
  const { server, screen, runs } = asked();
  expect(await screen()).toBe("working");
  expect(runs()).toBe(1);
  server.grants = [{ operation_ref: "new", status: "PROPOSED" }];
  expect(await screen()).toBe("permission");
});

test("another new branch is asked for at once", async () => {
  const { server, screen, runs } = asked();
  await screen();
  server.branch = "newer";
  await screen();
  expect(runs()).toBe(2);
});
