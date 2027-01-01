// A booked visit, cancelling it, and changing the time before it, as text.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

let practice: object | null = null;

vi.stubGlobal("window", {
  location: { origin: "http://page.test" },
  addEventListener: () => {},
});
vi.stubGlobal("location", { hash: "", origin: "http://page.test" });
vi.mock("@/api/browser", () => ({
  session: {
    now: () => Date.parse("2030-01-01T10:00:00Z"),
    who: () => "meera",
    practicePassword: () => undefined,
    practice: () => practice,
  },
  booking: {},
}));

const { OwnerVisit, Form, AnswerFailed } = await import("./visit");
const { Failed } = await import("./parts");
const { GuestVisit } = await import("./guest");
const { List, rowOf } = await import("./visits");
const { story } = await import("./so-far");
const { Which } = await import("./desk");
const { parse } = await import("@/route");
const { default: Stopped, Pick, Ask, Shown, Stuck } = await import("./stopped");

const html = (node: React.ReactElement) =>
  renderToStaticMarkup(node)
    .replaceAll("\u00a0", " ")
    .replaceAll("&#x27;", "'");

const SLOT = "2030-01-03T04:30:00Z";
const data = (screen: string, slot = SLOT) =>
  ({
    owner: true,
    screen,
    workflow: {
      workflow_id: "w",
      subject_ref: "s",
      created_at: "2030-01-01T09:00:00Z",
      expires_at: "2030-01-02T10:00:00Z",
      operations: [{ operation: "book_appointment", state: "COMPLETED" }],
    },
    grant: {
      grant_id: "g",
      status: "CONSUMED",
      expires_at: "2030-01-01T10:15:00Z",
    },
    op: { operation_ref: "r", state: "COMPLETED" },
    visit: {
      department: "cardiology",
      name: "Cardiology (heart)",
      slot,
      status: "BOOKED",
    },
  }) as never;

const show = (
  screen: string,
  part?: "cancel" | "change" | "add",
  slot = SLOT,
) =>
  html(<OwnerVisit data={data(screen, slot)} part={part} reload={() => {}} />);

describe("a booked visit", () => {
  test("says where and the phone, both marked as made up", () => {
    const out = show("booked");
    for (const text of [
      "Where",
      "Demo Hospital, 12 Sample Road",
      "Made-up address",
      "Phone",
      "000 000 0000",
      "Made-up number",
      "Add to calendar",
      "To change the day, cancel this visit and book a new one.",
    ])
      expect(out).toContain(text);
    expect(out).toContain('href="#/visits/w/cancel"');
    expect(out).not.toContain("can’t change or cancel");
  });

  test("whose time has passed cannot be cancelled", () => {
    const past = "2029-12-31T04:30:00Z";
    expect(show("booked", undefined, past)).not.toContain("Cancel this visit");
    expect(show("booked", "cancel", past)).not.toContain("Yes, cancel");
  });

  test("asks before it is cancelled", () => {
    const out = show("booked", "cancel");
    expect(out).toContain("Cancel this visit?");
    expect(out).toContain("Cardiology, Thursday 3 January, 10:00 am.");
    expect(out.indexOf("No, keep it")).toBeLessThan(
      out.indexOf("Yes, cancel the visit"),
    );
  });
});

describe("a cancelled visit", () => {
  test("says so on its page, with nothing to add or to save", () => {
    for (const part of [undefined, "add", "cancel"] as const) {
      const out = show("cancelled", part);
      expect(out).toContain("You cancelled this visit");
      expect(out).not.toContain("Add to calendar");
      expect(out).not.toContain("Add someone");
      expect(out).not.toContain("Yes, cancel");
    }
  });

  test("says so in the list, and is not the next visit", () => {
    expect(rowOf(data("cancelled"), []).answer).toBe(
      "You cancelled this visit.",
    );
    const out = html(
      <List
        data={{ visits: [data("cancelled")], waiting: [], active: undefined }}
      />,
    );
    expect(out).not.toContain("Your next visit");
  });

  test("says so in what happened", () => {
    const { end } = story(
      [
        {
          event_type: "VISIT_CANCELLED",
          occurred_at: "2030-01-01T10:00:00Z",
          workflow_id: "w",
          service_id: "demo-hospital",
          claim_categories: [],
        },
      ],
      null,
      "",
      {},
    );
    expect(end.flatMap((line) => line.lines)).toContain(
      "You cancelled this visit.",
    );
  });
});

describe("a failed answer to Cancel this visit", () => {
  const unknown = "We don’t know yet if your visit is cancelled";
  const failed = (code: string, part?: "cancel") => {
    const answer = { failed: code, reset: () => {} };
    return {
      shown: html(
        <AnswerFailed part={part} answer={answer} cancel={() => {}} />,
      ),
      normal: html(<Failed answer={answer} />),
    };
  };

  test("that was lost says that it is not known", () => {
    const { shown } = failed("CONNECTION_LOST", "cancel");
    expect(shown).toContain(unknown);
    expect(shown).toContain("Try again");
  });

  test("of another kind, or elsewhere, is the normal failure screen", () => {
    for (const out of [
      failed("CONFLICT", "cancel"),
      failed("CONNECTION_LOST"),
    ]) {
      expect(out.shown).toBe(out.normal);
      expect(out.shown).not.toContain(unknown);
    }
  });
});

describe("a cancel that did not finish", () => {
  test("is never shown as cancelled, and can be sent again", () => {
    for (const part of [undefined, "add", "cancel"] as const) {
      const out = show("cancel-unfinished", part);
      expect(out).toContain("We could not finish cancelling");
      expect(out).toContain(
        "The time is free again, but a pass for this visit may still work.",
      );
      expect(out).toContain("Try again");
      expect(out).not.toContain("You cancelled");
    }
  });

  test("stands first among those that need her", () => {
    const booked = data("booked") as { workflow: object };
    const other = {
      ...booked,
      workflow: { ...booked.workflow, workflow_id: "b" },
    } as never;
    const out = html(
      <List
        data={{
          visits: [other, data("cancel-unfinished")],
          waiting: [],
          active: undefined,
        }}
      />,
    );
    expect(out).toContain("Cancelling is not finished.");
    expect(out.indexOf('href="#/visits/w"')).toBeLessThan(
      out.indexOf('href="#/visits/b"'),
    );
  });
});

test("the invited person is told that the pass ended, and not why", () => {
  const out = html(
    <GuestVisit
      data={
        {
          owner: false,
          screen: "pass-ended",
          workflow: { workflow_id: "w" },
          op: { state: "CANCELLED" },
        } as never
      }
      reload={() => {}}
    />,
  );
  expect(out).toContain("Your pass has ended");
  expect(out).not.toMatch(/cancel/i);
});

describe("changing the day or time before the booking", () => {
  const asking = (screen: string) => show(screen);

  test("is a link on the last question, also after the desk", () => {
    for (const screen of ["confirm", "desk-yes"]) {
      const out = asking(screen);
      expect(out).toContain('href="#/visits/w/change"');
      expect(out).toContain("Change the day or time");
      expect(out).not.toContain("Wrong day?");
    }
  });

  test("opens the form with everything that was sent", () => {
    const out = html(
      <Form
        data={data("confirm")}
        change
        answer={{ sending: undefined } as never}
        reload={() => {}}
        loaded={{
          options: {
            token: "t",
            departments: [{ id: "cardiology", name: "Cardiology (heart)" }],
            slots: [SLOT],
          },
          reason: "Chest pain",
        }}
      />,
    );
    expect(out).toContain('<option value="cardiology" selected="">');
    expect(out).toContain(`<option value="${SLOT}" selected="">`);
    expect(out).toContain("Chest pain");
    expect(out).toContain("Back to the question");
  });
});

test("the two new addresses", () => {
  for (const part of ["cancel", "change"])
    expect(parse(`#/visits/w/${part}`)).toEqual({
      page: "visits",
      id: "w",
      part,
    });
});

test("the desk says how many wait and shows no ticket to copy", () => {
  const out = html(
    <Which
      waiting={[
        {
          ticket: "4B7E",
          department: "cardiology",
          slot: SLOT,
          expires_at: "2030-01-02T04:30:00Z",
        },
      ]}
      typed=""
      onType={() => {}}
      pick={() => {}}
    >
      {null}
    </Which>,
  );
  expect(out).toContain("1 person is waiting.");
  expect(out).toContain("Type the ticket");
  expect(out).not.toContain("4B7E");
});

describe("Meera's home", () => {
  test("leads straight to the visit that needs an answer, and only then", () => {
    const home = (screen: string) =>
      html(
        <List
          data={{ visits: [data(screen)], waiting: [], active: undefined }}
        />,
      );
    expect(home("permission")).toMatch(
      /<a[^>]*href="#\/visits\/w"[^>]*>Answer now</,
    );
    expect(home("permission")).not.toContain("Book another visit");
    expect(home("booked")).not.toContain("Answer now");
  });
});

describe("see what gets stopped", () => {
  const steps = [
    { said: "May I book a visit for Meera?", by: "AI agent to SvaGrant" },
    { said: "No. You can’t.", by: "SvaGrant to AI agent", refused: true },
  ];
  const refused = { accepted: false, workflowId: "w9", steps } as const;
  const row = () =>
    html(<List data={{ visits: [], waiting: [], active: undefined }} />);

  test("is the last row, only in a practice copy", () => {
    expect(row()).not.toContain("#/stopped");
    practice = {};
    expect(row()).toContain('href="#/stopped"');
    expect(row()).toContain("Four situations to try. Nothing is booked.");
    practice = null;
  });

  test("a real account gets no situation", () => {
    expect(html(<Stopped kind="twice" />)).not.toContain("Yes, send");
  });

  test("lists four, and asks first, the password only where details go", () => {
    const list = html(<Pick />);
    for (const kind of ["too-much", "taken-back", "twice", "run-out"])
      expect(list).toContain(`href="#/stopped/${kind}"`);
    for (const [kind, asks] of [
      ["too-much", false],
      ["taken-back", false],
      ["twice", true],
      ["run-out", true],
    ] as const) {
      const out = html(<Ask kind={kind} start={async () => {}} />);
      expect(out.includes('type="password"')).toBe(asks);
    }
    expect(html(<Ask kind="taken-back" start={async () => {}} />)).toContain(
      "takes that back at once",
    );
  });

  test("shows the result closed, and the steps when opened", () => {
    const closed = html(<Shown kind="too-much" outcome={refused} />);
    expect(closed).toContain("The AI agent was stopped");
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain("May I book");
    const open = html(<Shown kind="too-much" outcome={refused} opened />);
    expect(open).toContain('href="#/developer/w9"');
    expect(open).toContain('<p class="font-medium">No. You can’t.</p>');
  });

  test("an accepted wrong call is never shown as stopped", () => {
    const out = html(<Shown kind="too-much" outcome={{ accepted: true }} />);
    expect(out).toContain("This should have been refused. It was not.");
    expect(out).not.toContain("was stopped");
    expect(out).not.toContain("circle-check");
    expect(out).not.toContain("circle-x");
  });

  test("a limit is called a limit, never the connection", () => {
    const stuck = (code: string) => {
      const answer = { failed: code, reset: () => {} };
      return {
        shown: html(<Stuck answer={answer} />),
        normal: html(<Failed answer={answer} />),
      };
    };
    const limit = stuck("RATE_LIMITED");
    expect(limit.shown).toBe(limit.normal);
    expect(limit.shown).not.toContain("internet connection");
    expect(stuck("CONNECTION_LOST").shown).toContain("That did not work");
  });

  test("its addresses", () => {
    expect(parse("#/stopped")).toEqual({ page: "stopped" });
    expect(parse("#/stopped/run-out")).toEqual({
      page: "stopped",
      id: "run-out",
    });
    expect(parse("#/stopped/other")).toEqual({ page: "missing" });
  });
});
