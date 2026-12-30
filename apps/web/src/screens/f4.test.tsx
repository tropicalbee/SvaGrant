// What the two reviews of the built pages found, rendered to text.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

import { clock, slotLong, birth } from "@/booking/words";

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

const { OwnerVisit } = await import("./visit");
const { GuestVisit, SaidNo } = await import("./guest");
const { SendLink } = await import("./add");
const { Share } = await import("./share");
const { List, rowOf } = await import("./visits");
const { Answered } = await import("./desk");
const { Home, Shared, Stop, WalletSaidNo } = await import("./wallet");
const { story, talk } = await import("./so-far");
const { Side } = await import("@/developer/side");
const { Failed, Links, Loaded, passwordProblem } = await import("./parts");
const { entries, holders, lastLine, summary } =
  await import("@/booking/history");
const { parse } = await import("@/route");

const html = (node: React.ReactElement) =>
  renderToStaticMarkup(node).replaceAll("\u00a0", " ");

const ANSWER_BY = "2030-01-01T10:12:00Z";
const GRANT_END = "2030-01-02T09:00:00Z";
const data = (screen: string, more: object = {}, extra: object = {}) =>
  ({
    owner: true,
    screen,
    workflow: {
      workflow_id: "w",
      subject_ref: "s",
      created_at: "2030-01-01T10:00:00Z",
      expires_at: "2030-01-02T10:00:00Z",
      operations: [],
      ...more,
    },
    grant: { grant_id: "g", status: "ACTIVE", expires_at: GRANT_END },
    op: { operation_ref: "r", state: "AWAITING_OPERATION_APPROVAL" },
    visit: {
      department: "cardiology",
      name: "Cardiology (heart)",
      slot: "2030-01-03T04:30:00Z",
      status: "ASKED",
    },
    ...extra,
  }) as never;

const consent = (service = "demo-hospital") =>
  ({
    request_id: "c",
    workflow_id: "w",
    service_id: service,
    purpose:
      service === "demo-hospital"
        ? "patient_registration"
        : "attendant_registration",
    requested_claims: [
      "full_name",
      service === "demo-hospital" ? "date_of_birth" : "age_over_18",
    ],
    audience: service,
    expires_at: "2030-01-01T10:15:00Z",
  }) as never;

const item = (event_type: string, service_id = "demo-hospital") => ({
  event_type,
  occurred_at: "2030-01-01T10:00:00Z",
  workflow_id: "w",
  service_id,
  claim_categories: ["full_name"],
});

const clocked = (at: string) => clock(at).replaceAll("\u00a0", " ");

test("only an item marked as a demonstration says so", () => {
  const now = Date.parse("2030-01-01T11:00:00Z");
  const note = " This was a demonstration.";
  for (const event of ["CONSENT_APPROVED", "CONSENT_REQUESTED"]) {
    const marked = { ...item(event), demonstration: true };
    for (const other of [item(event), { ...marked, demonstration: false }]) {
      expect(entries([other])[0].text).not.toContain("demonstration");
      expect(lastLine([other], now)).not.toContain("demonstration");
    }
    const [entry] = entries([marked]);
    expect(entry.text).toBe(entries([item(event)])[0].text + note);
    expect(lastLine([marked], now)).toBe(lastLine([item(event)], now) + note);
  }
});

test("an ended ticket does not say that nothing was booked", () => {
  const out = html(<Answered ticket="4B7E" what="ended" done={() => {}} />);
  expect(out).not.toContain("Nothing was booked.");
  expect(out).toContain("It ran out, or it was answered at another desk.");
  expect(out).toContain("Look at “All visits” before you ask the person");
});

test("sharing stopped is what a refused send says", () => {
  const out = html(
    <Failed answer={{ failed: "SHARING_LOCKED", reset: () => {} }} />,
  );
  expect(out).toContain("Sharing is stopped");
  expect(out).toContain("Turn sharing on");
  expect(out).toContain('href="#/wallet"');
});

describe("a practice link", () => {
  const link = (
    <SendLink
      link="http://page.test/#/join/abc"
      expiresAt="2030-01-02T10:00:00Z"
      visit="#/visits/w"
    />
  );
  test("is opened here, as Tara", () => {
    practice = {};
    const out = html(link);
    expect(out).toContain(
      "You are practising, so open the link here and be Tara",
    );
    expect(out).toContain("Open it and be Tara");
    practice = null;
  });
  test("a real account keeps its words", () => {
    expect(html(link)).not.toContain("be Tara");
  });
});

describe("the last question ends when the server says", () => {
  test("the owner's, and the list", () => {
    const given = data("confirm", { answer_by: ANSWER_BY });
    expect(html(<OwnerVisit data={given} reload={() => {}} />)).toContain(
      `until ${clocked(ANSWER_BY)}`,
    );
    expect(rowOf(given, []).answer.replaceAll("\u00a0", " ")).toBe(
      `Needs your answer by ${clocked(ANSWER_BY)}.`,
    );
  });
  test("the invited person's", () => {
    const given = data("confirm", { answer_by: ANSWER_BY }, { owner: false });
    expect(html(<GuestVisit data={given} reload={() => {}} />)).toContain(
      `until ${clocked(ANSWER_BY)}`,
    );
  });
});

describe("words by service", () => {
  const pass = [
    item("VERIFICATION_SUCCEEDED", "demo-attendant"),
    item("OPERATION_AUTHORIZED", "demo-attendant"),
    item("OPERATION_EXECUTED", "demo-attendant"),
    item("GRANT_CONSUMED", "demo-attendant"),
    item("DELEGATION_APPROVED", "demo-attendant"),
  ];
  test("the pass desk holds nothing", () => {
    expect(holders(pass).size).toBe(0);
    expect(summary(pass)).toBe("No one has your details.");
  });
  test("the log speaks of a pass", () => {
    const said = entries(pass)
      .map((entry) => entry.text)
      .join(" ");
    expect(said).toContain("You said yes to the pass.");
    expect(said).toContain("The pass desk made your pass.");
    expect(said).toContain("You let the AI agent get one pass.");
    expect(said).not.toMatch(/visit|booking/);
  });
  test("after sharing and after saying no", () => {
    for (const out of [
      html(<Shared consent={consent("demo-attendant")} />),
      html(<WalletSaidNo service="demo-attendant" />),
    ]) {
      expect(out).toContain("pass");
      expect(out).not.toMatch(/hospital has|date of birth were|not booked/);
    }
  });
  test("Go to my visit opens that visit", () => {
    expect(html(<Shared consent={consent()} />)).toContain('href="#/visits/w"');
  });
});

test("no link without something to do", () => {
  // @ts-expect-error a link needs an address or something to do
  const dead = <Links items={[{ label: "Nothing" }]} />;
  expect(dead).toBeTruthy();
  const out = html(
    <Share
      consent={consent("demo-attendant")}
      onShared={() => {}}
      onRefused={async () => {}}
    />,
  );
  expect(out).toContain("No digital ID? At the hospital, ask the desk if you");
  expect(out).not.toMatch(/<button[^>]*>No digital ID/);
});

describe("No, thanks", () => {
  test("the owner is not told, and a stranger gets no button to visits", () => {
    const out = html(<SaidNo untold signedIn={false} />);
    expect(out).toContain("They are not told. Please tell them yourself.");
    expect(out).toContain("You can close this page.");
    expect(out).not.toContain("#/visits");
  });
  test("a no the server recorded says neither", () => {
    const out = html(<SaidNo />);
    expect(out).not.toContain("They are not told");
    expect(out).toContain("#/visits");
  });
});

test("the practice desk has an address of its own", () => {
  expect(parse("#/desk/practice")).toEqual({
    page: "desk",
    part: "practice",
  });
});

test("an untrusted request: refuse only it, or stop all", () => {
  const out = html(
    <Stop consent={consent()} reload={() => {}} done={() => {}} />,
  );
  expect(out).toContain("Back to the question");
  expect(out.indexOf("Stop all sharing<")).toBeGreaterThan(0);
  expect(out.indexOf("Stop all sharing<")).toBeLessThan(
    out.indexOf("Refuse only this request<"),
  );
});

describe("sharing stopped while a request waits", () => {
  const words =
    "Demo Hospital is waiting for your answer. Turn sharing on to see it.";
  test("in the wallet", () => {
    const out = html(
      <Home
        title="Meera’s ID wallet"
        name="Meera"
        stopped
        consent={consent()}
        activity={[]}
        reload={() => {}}
      />,
    );
    expect(out).toContain(words);
  });
  test("in the visit", () => {
    const given = data("who", {}, { stopped: true });
    expect(html(<OwnerVisit data={given} reload={() => {}} />)).toContain(
      words,
    );
  });
});

test("what happened so far: her answers are hers, to the booking", () => {
  const told = story(
    [
      "WORKFLOW_CREATED",
      "DELEGATION_REQUESTED",
      "DELEGATION_APPROVED",
      "OPERATION_AUTHORIZED",
      "OPERATION_EXECUTED",
      "GRANT_CONSUMED",
    ].map((type) => item(type)),
    null,
    "",
    {},
  );
  const all = [...told.open, ...told.hidden, ...told.end];
  const by = (who: string) =>
    all
      .filter((line) => line.who === who)
      .flatMap((line) => line.lines)
      .join(" ");
  expect(by("agent")).not.toContain("yes");
  expect(by("you")).toContain("Yes, allow one visit.");
  expect(by("you")).toContain("Yes, book it.");
  expect(by("hospital")).toContain("Your visit is booked.");
});

test("a booking the hospital refused is not said to be booked", () => {
  // The gateway records OPERATION_EXECUTED for a refusal too.
  const refused = [item("OPERATION_AUTHORIZED"), item("OPERATION_EXECUTED")];
  const { end } = story(refused, null, "", {});
  expect(end.flatMap((line) => line.lines).join(" ")).toBe("Yes, book it.");
  expect(entries(refused).map((entry) => entry.text)).toEqual([
    "You said yes to the booking.",
  ]);
});

test.each([
  ["demo-hospital", "Demo Hospital"],
  ["demo-attendant", "The pass desk"],
])("a refused check by %s is in the wallet's log", (service, who) => {
  const said = entries([item("VERIFICATION_FAILED", service)]);
  expect(said.map((entry) => entry.text)).toEqual([
    `${who} could not accept your ID.`,
  ]);
});

test("a refused check is in what happened so far", () => {
  const { end } = story([item("VERIFICATION_FAILED")], null, "", {});
  expect(end).toMatchObject([
    { who: "hospital", lines: ["We could not accept your ID."] },
  ]);
});

test("an empty password says so", () => {
  expect(passwordProblem("EMPTY")).toBe("Type your password first.");
});

test("times and dates do not break", () => {
  expect(slotLong("2030-06-01T09:00:00Z")).toMatch(
    /1\u00a0June, 2:30\u00a0pm$/,
  );
  expect(birth("1964-05-12")).toBe("12\u00a0May\u00a01964");
});

test("a stopped visit's row says who stopped it", () => {
  expect(rowOf(data("stopped"), []).answer).toMatch(/You stopped it\.$/);
});

describe("the list never invites a second booking", () => {
  const row = (id: string, screen: string) => {
    const given = data(screen) as unknown as { workflow: object };
    return { ...given, workflow: { ...given.workflow, workflow_id: id } };
  };
  const list = (...visits: object[]) =>
    html(<List data={{ visits, waiting: [], active: undefined } as never} />);
  // Either label of the button.
  const BOOK = />Book (a hospital|another) visit</;

  test("an unanswered visit comes first, with one button that opens it", () => {
    const out = list(row("done", "booked"), row("open", "unsure"));
    expect(out).toContain(
      "We don’t know yet if one visit is booked. Please don’t book again.",
    );
    expect(out).not.toMatch(BOOK);
    expect(out).toMatch(/href="#\/visits\/open"[^>]*>Check that visit/);
    expect(out).toContain(
      "Still no answer? Ask at the hospital desk, open 8 am to 6 pm.",
    );
    expect(out.lastIndexOf('href="#/visits/open"')).toBeLessThan(
      out.indexOf('href="#/visits/done"'),
    );
  });

  test.each(["booking", "working"])("%s: no book button", (screen) => {
    const out = list(row("a", screen));
    expect(out).toContain("The AI agent is working on a visit.");
    expect(out).not.toMatch(BOOK);
  });

  test("a visit that needs an answer comes before an unanswered one", () => {
    const out = list(row("open", "unsure"), row("ask", "confirm"));
    expect(out).toContain(
      "One visit needs your answer. We don’t know yet if another visit is booked. Please don’t book again.",
    );
    expect(out.indexOf('href="#/visits/ask"')).toBeLessThan(
      out.indexOf('href="#/visits/open"'),
    );
    expect(out).not.toMatch(BOOK);
  });

  test("with nothing open the button is there", () => {
    expect(list(row("done", "booked"))).toMatch(BOOK);
  });
});

describe("after time ran out", () => {
  const expired = (another: boolean) =>
    html(
      <OwnerVisit data={data("expired", {}, { another })} reload={() => {}} />,
    );

  test("the button starts a booking and does not only open the list", () => {
    const out = expired(false);
    expect(out).toContain(">Ask for a new visit</button>");
    expect(out).not.toContain('href="#/visits"');
  });

  test("with another visit open it goes to the list", () => {
    const out = expired(true);
    expect(out).not.toContain("Ask for a new visit");
    expect(out).toMatch(/href="#\/visits"[^>]*>Go to my visits/);
  });
});

describe("a slow load on the visits page", () => {
  const slow = (here: boolean) =>
    html(
      <Loaded
        load={{ slow: true, reload: () => {} } as never}
        title="Your visits"
        what="Loading."
        here={here}
      >
        {() => null}
      </Loaded>,
    );

  test("offers to load again, not a way to itself", () => {
    const out = slow(true);
    expect(out).toContain("We are still loading.");
    expect(out).toContain(">Try again</button>");
    expect(out).not.toContain('href="#/visits"');
  });

  test("elsewhere it still leads to the visits", () => {
    expect(slow(false)).toContain('href="#/visits"');
  });
});

describe("taking something away asks first", () => {
  const sentLink = {
    invitation: { status: "APPROVED", expires_at: "2030-01-01T12:00:00Z" },
  };
  const shown = (screen: string, part: string, more: object = {}) =>
    html(
      <OwnerVisit
        data={data(screen, more)}
        part={part as never}
        reload={() => {}}
      />,
    );

  test("the permission: the button only opens the question", () => {
    expect(shown("confirm", "agent")).toMatch(
      /href="#\/visits\/w\/take-back"[^>]*>Take it back/,
    );
    const question = shown("confirm", "take-back");
    expect(question).toContain("Take the permission back?");
    // Nothing has happened yet: the words say what a yes will do.
    expect(question).toContain("can’t book this visit after that.");
    expect(question).toContain("Nothing is booked yet.");
    expect(question).toContain("keeps the details you already sent");
  });

  test("the link: the button only opens the question", () => {
    expect(shown("booked", "add", sentLink)).toMatch(
      /href="#\/visits\/w\/stop-link"[^>]*>Stop this link/,
    );
    const question = shown("booked", "stop-link", sentLink);
    expect(question).toContain("Stop this link?");
    expect(question).toContain("Your visit stays booked.");
  });

  test("an old address asks nothing", () => {
    expect(shown("unsure", "take-back")).not.toContain(
      "Take the permission back?",
    );
    expect(shown("booked", "stop-link")).not.toContain("Stop this link?");
  });
});

test.each(["confirm", "desk-yes"])(
  "%s: the last step is numbered",
  (screen) => {
    expect(
      html(<OwnerVisit data={data(screen)} reload={() => {}} />),
    ).toContain("Step 4 of 4");
  },
);

test("a pass says how long it works", () => {
  const given = data("pass", {}, { owner: false, passCode: "7K2M" });
  expect(html(<GuestVisit data={given} reload={() => {}} />)).toContain(
    "It works for 14 days after it was made.",
  );
});

describe("a visit that failed says why", () => {
  test("on its screen and in the list", () => {
    const out = html(<OwnerVisit data={data("failed")} reload={() => {}} />);
    expect(out).toContain("The hospital could not accept your digital ID.");
    expect(out).toContain("choose the hospital desk instead");
    expect(rowOf(data("failed"), []).answer).toMatch(
      /Your digital ID was not accepted\.$/,
    );
  });
});

describe("the second review", () => {
  const visitOn = (slot: string) => ({
    department: "cardiology",
    name: "Cardiology (heart)",
    slot,
    status: "BOOKED",
  });
  const row = (id: string, screen: string, slot = "2030-01-03T04:30:00Z") => {
    const given = data(screen, {}, { visit: visitOn(slot) }) as unknown as {
      workflow: object;
    };
    return { ...given, workflow: { ...given.workflow, workflow_id: id } };
  };
  const list = (visits: object[], active?: object) =>
    html(<List data={{ visits, waiting: [], active } as never} />);
  const shown = (screen: string, extra: object = {}, more: object = {}) =>
    html(<OwnerVisit data={data(screen, more, extra)} reload={() => {}} />);

  test("no screen says a booked visit can be changed", () => {
    const out = shown("booked");
    // Since T13 a visit can be cancelled, but still not moved.
    expect(out).toContain(
      "To change the day, cancel this visit and book a new one.",
    );
    expect(out).not.toContain("To change or cancel");
  });

  test("the list names the next booked visit, not a past one", () => {
    const out = list([
      row("old", "booked", "2029-12-20T04:30:00Z"),
      row("later", "booked", "2030-01-09T04:30:00Z"),
      row("next", "booked"),
    ]);
    expect(out).toContain("Your next visit is Thursday 3 January, 10:00 am.");
    expect(out).toContain(">Book another visit<");
  });

  test("with only a past visit there is no next one", () => {
    const out = list([row("old", "booked", "2029-12-20T04:30:00Z")]);
    expect(out).toContain("Nothing needs your answer right now.");
    expect(out).toContain(">Book a hospital visit<");
  });

  test("an answer that is needed comes before the next visit", () => {
    const out = list([row("next", "booked"), row("ask", "confirm")]);
    expect(out).toContain("One visit needs your answer.");
    expect(out).not.toContain("Your next visit");
  });

  test.each([
    ["stopped", "You stopped it."],
    ["expired", "Time ran out."],
    ["failed", "Your digital ID was not accepted."],
    ["desk-no", "The desk could not accept your ID."],
  ])("the row of a %s visit says when it was asked", (screen, words) => {
    expect(rowOf(data(screen), []).answer.replaceAll("\u00a0", " ")).toBe(
      `Asked Tuesday 1 January. ${words}`,
    );
  });

  test("the desk ticket is not taken for a booking", () => {
    const ticket = { desk_ticket: "4B7E" };
    const out = shown("ticket", {}, ticket);
    expect(out).toContain("Your visit is not booked yet.");
    expect(out).toContain("Time you asked for");
    const booked = html(
      <OwnerVisit
        data={data("booked", ticket)}
        part="ticket"
        reload={() => {}}
      />,
    );
    expect(booked).not.toContain("not booked yet");
  });

  test("changing the time does not send her to the desk again", () => {
    for (const screen of ["desk-yes", "confirm"]) {
      expect(shown(screen)).not.toContain("checks your ID again");
      expect(shown(screen)).toContain('href="#/visits/w/change"');
    }
  });

  test("a wait has a way out, and stops only what can be stopped", () => {
    const working = shown("working");
    expect(working).toContain('href="#/visits"');
    expect(working).toContain('href="#/visits/w/stop"');
    const booking = shown("booking");
    expect(booking).toContain('href="#/visits"');
    expect(booking).not.toContain("/stop");
  });

  const pass = (extra: object) =>
    html(
      <GuestVisit
        data={data("pass", {}, { owner: false, passCode: "7K2M", ...extra })}
        reload={() => {}}
      />,
    );

  test("a pass names its last day, counted from its booking", () => {
    expect(pass({ passAt: "2029-12-29T10:00:00Z" })).toContain(
      "It works until Saturday 12 January.",
    );
    expect(pass({})).toContain("It works for 14 days after it was made.");
  });

  test.each([
    ["booking", "It is booking one visit."],
    ["unsure", "We don’t know yet if it has booked."],
  ])(
    "while %s the agent page and the list do not say it can",
    (screen, words) => {
      const agent = html(
        <OwnerVisit data={data(screen)} part="agent" reload={() => {}} />,
      );
      expect(agent).toContain(words);
      expect(agent).not.toContain("It can book one visit");
      const out = list([row("w", screen)], {
        workflow_id: "w",
        expires_at: GRANT_END,
      });
      expect(out).toContain(words);
      expect(out).not.toContain("It can book one visit");
    },
  );

  test("what happened on another day names the day", () => {
    const out = html(
      talk({
        lines: [{ who: "you", at: "2029-12-28T10:00:00Z", lines: ["Book."] }],
      }),
    );
    expect(out).toContain("Friday 28 December");
  });

  test("a developer page that did not load does not say there is no run", () => {
    const side = (failed: boolean) =>
      html(
        <Side
          open
          view="calls"
          counts={{}}
          runs={[]}
          failed={failed}
          onView={() => {}}
          onToggle={() => {}}
        />,
      );
    expect(side(true)).toContain("Did not load");
    expect(side(true)).not.toContain("None yet");
    expect(side(false)).toContain("None yet");
  });
});
