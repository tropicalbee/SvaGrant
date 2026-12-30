// Cancelling a booked visit, over a stand-in session.
import { expect, test } from "vitest";

import type { Session } from "@/api/session";
import { LiveError } from "@/live/http";

import { createBooking } from "./app";

function setup(owner = true) {
  const posted: string[] = [];
  const server = {
    op: "COMPLETED",
    branch: "r",
    visit: "BOOKED",
    broken: false,
    cancelledAt: null as string | null,
    activity: [] as { event_type: string; workflow_id: string }[],
    // The older page of the activity list, when there is one.
    older: [] as { event_type: string; workflow_id: string }[],
    madePass: true,
  };
  const operation = owner ? "book_appointment" : "issue_attendant_pass";
  const workflow = () => ({
    workflow_id: "w",
    ...(owner ? { subject_ref: "s" } : {}),
    operations: [{ operation, operation_ref: server.branch, state: server.op }],
  });
  const session = {
    epoch: () => 0,
    now: () => Date.parse("2030-01-01T10:00:00Z"),
    gateway: async (path: string, body?: object) => {
      if (body) posted.push(path);
      if (path.endsWith("/visit/cancel")) {
        server.visit = "CANCELLED";
        if (server.broken) throw new LiveError("INTERNAL_ERROR");
        server.op = "CANCELLED";
        return workflow();
      }
      if (path.endsWith("/workflows/w")) return workflow();
      if (path.includes("/delegations"))
        return {
          items: [
            {
              workflow_id: "w",
              operation,
              operation_ref: server.branch,
              status: "CONSUMED",
              issued_at: "2030-01-01T09:00:00Z",
            },
          ],
        };
      if (path.includes("/bookings"))
        if (!server.madePass) return { items: [] };
        else
          return {
            items: [
              {
                workflow_id: "w",
                operation,
                state: "SUCCEEDED",
                created_at: "2030-01-01T09:00:00Z",
                pass_code: server.cancelledAt ? null : "7KQ4",
                cancelled_at: server.cancelledAt,
              },
            ],
          };
      if (path.includes("cursor=page2")) return { items: server.older };
      if (path.includes("/activity"))
        return {
          items: server.activity,
          next_cursor: server.older.length ? "page2" : null,
        };
      return { input_token: "t", ticket: "k" };
    },
    withToken: async (_service: string, path: string) =>
      path === "/visits/current"
        ? {
            department: "cardiology",
            slot: "2030-01-03T04:30:00Z",
            status: server.visit,
          }
        : { slots: [], departments: [] },
  } as unknown as Session;
  const booking = createBooking(
    session,
    async () => {},
    async () => {},
  );
  return { booking, server, posted };
}

test("a cancelled visit is read as cancelled, not as the booked one kept", async () => {
  const { booking, posted } = setup();
  expect((await booking.visit("w")).screen).toBe("booked");
  await booking.cancelVisit("w");
  expect(posted).toContain("/api/v1/citizen/workflows/w/visit/cancel");
  expect((await booking.visit("w")).screen).toBe("cancelled");
});

test("a cancel that did not finish shows, also after its failure", async () => {
  const { booking, server } = setup();
  expect((await booking.visit("w")).screen).toBe("booked");
  server.broken = true;
  await expect(booking.cancelVisit("w")).rejects.toThrow("INTERNAL_ERROR");
  expect((await booking.visit("w")).screen).toBe("cancel-unfinished");
});

test("a cancel from another device is not hidden by what was kept", async () => {
  const { booking, server } = setup();
  expect((await booking.visit("w")).screen).toBe("booked");
  server.op = "CANCELLED";
  server.visit = "CANCELLED";
  expect((await booking.visit("w")).screen).toBe("cancelled");
});

test("a visit she stopped before the booking is still a stopped one", async () => {
  const { booking, server } = setup();
  server.op = "CANCELLED";
  server.visit = "ASKED";
  expect((await booking.visit("w")).screen).toBe("stopped");
});

test("the invited person's pass has ended, with no code", async () => {
  const { booking, server } = setup(false);
  server.op = "CANCELLED";
  server.cancelledAt = "2030-01-01T09:30:00Z";
  const found = await booking.visit("w");
  expect(found.screen).toBe("pass-ended");
  expect(JSON.stringify(found)).not.toContain("7KQ4");
});

test("who said no herself is still told that, not that the pass ended", async () => {
  const { booking, server } = setup(false);
  server.op = "CANCELLED";
  server.madePass = false;
  server.activity = [{ event_type: "OPERATION_DECLINED", workflow_id: "w" }];
  expect((await booking.visit("w")).screen).toBe("said-no");
});

test("a no older than the first page of her activity is still her no", async () => {
  const { booking, server } = setup(false);
  server.op = "CANCELLED";
  server.madePass = false;
  server.activity = [{ event_type: "DATA_SHARED", workflow_id: "x" }];
  server.older = [{ event_type: "CONSENT_REJECTED", workflow_id: "w" }];
  expect((await booking.visit("w")).screen).toBe("said-no");
});

test("after a second link, a cancel is not answered with her earlier no", async () => {
  const { booking, server } = setup(false);
  server.op = "CANCELLED";
  server.madePass = false;
  server.activity = [{ event_type: "OPERATION_DECLINED", workflow_id: "w" }];
  expect((await booking.visit("w")).screen).toBe("said-no");
  // She accepted a new link, and then the visit was cancelled.
  server.branch = "r2";
  server.activity = [
    { event_type: "INVITATION_ACCEPTED", workflow_id: "w" },
    ...server.activity,
  ];
  expect((await booking.visit("w")).screen).toBe("no-pass");
});

test("who never had a pass is not told that her pass ended", async () => {
  const { booking, server } = setup(false);
  server.op = "CANCELLED";
  server.madePass = false;
  expect((await booking.visit("w")).screen).toBe("no-pass");
});
