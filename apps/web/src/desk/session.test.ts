import { describe, expect, test } from "vitest";

import { departments } from "../../../../services/hospital/src/visits";

import { createDesk, departments as names, IDLE_MS } from "./session";
import {
  homeView,
  visitTitle,
  visitLine,
  countsLine,
  type Visit,
} from "./view";

const TOKEN = `sgk_${"t".repeat(43)}`;

function desk() {
  let time = 0;
  const calls: {
    key: string;
    auth: string;
    unattended: string | null;
    body?: string;
  }[] = [];
  const answers = new Map<string, () => Response | Promise<Response>>();
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const key = `${init.method ?? "GET"} ${url.pathname}`;
    calls.push({
      key,
      auth: new Headers(init.headers).get("authorization") ?? "",
      unattended: new Headers(init.headers).get("x-unattended"),
      body: init.body as string,
    });
    const answer = answers.get(key);
    if (answer) return answer();
    if (key === "POST /svc/hospital/staff/sessions")
      return Response.json(
        { token: TOKEN, name: "Priya", expires_at: "2099-01-01T00:00:00Z" },
        { status: 201 },
      );
    if (key === "DELETE /svc/hospital/staff/sessions/current")
      return new Response(null, { status: 204 });
    return Response.json({ waiting: [], next: null, counts: {} });
  }) as typeof globalThis.fetch;
  const it = createDesk({
    fetch,
    origin: "http://page.test",
    now: () => time,
  });
  return {
    it,
    calls,
    answers,
    pass: (ms: number) => (time += ms),
  };
}

describe("PRIV: the staff session ends without use", () => {
  test("15 minutes idle drops the token, though the server is unreachable", async () => {
    const d = desk();
    await d.it.signIn("priya", "secret-pass");
    d.answers.set("DELETE /svc/hospital/staff/sessions/current", () => {
      throw new TypeError("offline");
    });
    d.pass(IDLE_MS - 1);
    d.it.check();
    expect(d.it.state().status).toBe("in");
    d.pass(1);
    d.it.check();
    expect(d.it.state()).toEqual({ status: "out", reason: "timed-out" });
    await expect(d.it.get("/staff/desk")).rejects.toThrow("SESSION_ENDED");
    expect(JSON.stringify(d.it.state())).not.toContain("Priya");
  });

  test("asking for the desk by itself is not use", async () => {
    const d = desk();
    await d.it.signIn("priya", "secret-pass");
    for (let i = 0; i < 15; i++) {
      d.pass(60_000);
      await d.it.get("/staff/desk").catch(() => {});
    }
    d.it.check();
    expect(d.it.state().status).toBe("out");
  });

  test("a press keeps it open, but not one that comes too late", async () => {
    const d = desk();
    await d.it.signIn("priya", "secret-pass");
    d.pass(IDLE_MS - 1000);
    d.it.used();
    d.pass(IDLE_MS - 1000);
    d.it.check();
    expect(d.it.state().status).toBe("in");
    d.pass(IDLE_MS);
    d.it.used();
    expect(d.it.state().status).toBe("out");
  });

  test("AUTH: only the first request after a press is not marked unattended", async () => {
    const d = desk();
    await d.it.signIn("priya", "secret-pass");
    const sent = async (path = "/staff/visits") => {
      await d.it.get(path);
      return d.calls.at(-1)!.unattended;
    };
    expect([await sent(), await sent()]).toEqual(["1", "1"]);
    d.pass(1000);
    d.it.used();
    expect([await sent(), await sent()]).toEqual([null, "1"]);

    // A request that fails has not told the hospital: the press is still owed.
    d.pass(1000);
    d.it.used();
    d.answers.set("GET /svc/hospital/staff/visits", () => {
      throw new TypeError("offline");
    });
    await expect(sent()).rejects.toThrow();
    expect(d.calls.at(-1)!.unattended).toBeNull();
    d.answers.delete("GET /svc/hospital/staff/visits");
    expect([await sent(), await sent()]).toEqual([null, "1"]);

    // The hospital does not count the desk, so it uses nothing up.
    d.pass(1000);
    d.it.used();
    await sent("/staff/desk");
    expect([await sent(), await sent()]).toEqual([null, "1"]);
  });

  test("AUTH: a repeat answered late does not make the press count twice", async () => {
    const d = desk();
    await d.it.signIn("priya", "secret-pass");
    let release!: () => void;
    d.answers.set(
      "GET /svc/hospital/staff/visits",
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(Response.json({ items: [] }));
        }),
    );
    // Marked, and still waiting while the press is counted by another request.
    const slow = d.it.get("/staff/visits");
    d.pass(1000);
    d.it.used();
    await d.it.get("/staff/visits/v");
    expect(d.calls.at(-1)!.unattended).toBeNull();
    release();
    await slow;
    d.answers.delete("GET /svc/hospital/staff/visits");
    await d.it.get("/staff/visits");
    expect(d.calls.at(-1)!.unattended).toBe("1");
  });

  test("AUTH: the server ending the session ends it here too", async () => {
    const d = desk();
    await d.it.signIn("priya", "secret-pass");
    d.answers.set("GET /svc/hospital/staff/desk", () =>
      Response.json({ error: "SESSION_ENDED" }, { status: 401 }),
    );
    await expect(d.it.get("/staff/desk")).rejects.toThrow("SESSION_ENDED");
    expect(d.it.state()).toEqual({ status: "out", reason: "timed-out" });
  });

  test("signing out clears the screen before the server answers", async () => {
    const d = desk();
    await d.it.signIn("priya", "secret-pass");
    let release!: () => void;
    d.answers.set(
      "DELETE /svc/hospital/staff/sessions/current",
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(new Response(null, { status: 204 }));
        }),
    );
    const done = d.it.signOut();
    expect(d.it.state()).toEqual({ status: "out", reason: "signed-out" });
    release();
    await done;
    expect(d.calls.at(-1)!.auth).toBe(`Bearer ${TOKEN}`);
  });

  test("an answer asked for before the sign-out is thrown away", async () => {
    const d = desk();
    await d.it.signIn("priya", "secret-pass");
    let release!: () => void;
    d.answers.set(
      "GET /svc/hospital/staff/visits/v",
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(Response.json({ name: "Meera Raman" }));
        }),
    );
    const late = d.it.get("/staff/visits/v");
    const refused = expect(late).rejects.toThrow("SWITCHED");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await d.it.signOut();
    release();
    await refused;
  });
});

const waiting = (ticket: string) => ({
  ticket,
  department: "eye",
  slot: "2030-01-03T04:30:00Z",
  expires_at: "2030-01-02T04:30:00Z",
});

describe("what the desk shows", () => {
  test("a waiting person's card opens only after the ticket was typed", () => {
    expect(homeView([waiting("4B7E")], undefined, false)).toEqual({
      kind: "which",
    });
  });

  test("a new ticket never replaces the one on screen", () => {
    const first = waiting("4B7E");
    expect(homeView([waiting("9C2D"), first], first, false)).toEqual({
      kind: "ticket",
      ticket: first,
    });
  });

  test("the field being typed in stays", () => {
    expect(homeView([waiting("4B7E")], undefined, true).kind).toBe("which");
    expect(homeView([], undefined, true).kind).toBe("which");
  });

  test("none, one and several", () => {
    expect(homeView([], undefined, false).kind).toBe("none");
    expect(
      homeView([waiting("4B7E"), waiting("9C2D")], undefined, false).kind,
    ).toBe("which");
  });

  const visit = (more: Partial<Visit>): Visit => ({
    visit_id: "v",
    ticket: null,
    name: null,
    department: "eye",
    slot: "2030-01-03T04:30:00Z",
    status: "BOOKED",
    checked_with: "STAFF",
    ...more,
  });

  test("a visit without a name is called by its ticket", () => {
    expect(visitTitle(visit({ name: "Meera Raman" }))).toBe("Meera Raman");
    expect(visitTitle(visit({ ticket: "7A10" }))).toBe("Ticket 7A10");
    expect(visitTitle(visit({ status: "REFUSED", checked_with: null }))).toBe(
      "Digital ID not accepted",
    );
    expect(visitTitle(visit({}))).toBe("No name stored");
    expect(visitLine(visit({ ticket: "7A10" }))).toMatch(
      /^No name stored\. Eye clinic, /,
    );
  });

  test("a waiting person's ticket is in no title, so it cannot be copied", () => {
    const at = {
      status: "WAITING",
      ticket: "4B7E",
      checked_with: null,
    } as const;
    expect(visitTitle(visit(at))).toBe("Waiting at the desk");
    expect(visitLine(visit(at))).not.toContain("4B7E");
  });

  test("counts leave the zeros out", () => {
    expect(countsLine({ waiting: 0, booked: 2, refused: 1 })).toBe(
      "2 booked, 1 refused.",
    );
    expect(countsLine({ waiting: 0, booked: 0, refused: 0 })).toBe(
      "No visits yet.",
    );
  });

  test("the departments are the hospital's", () => {
    expect(names).toEqual(
      Object.fromEntries(departments.map((item) => [item.id, item.name])),
    );
  });
});
