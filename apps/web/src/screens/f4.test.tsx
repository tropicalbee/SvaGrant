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
const { rowOf } = await import("./visits");
const { Answered } = await import("./desk");
const { Home, Shared, Stop, WalletSaidNo } = await import("./wallet");
const { story } = await import("./so-far");
const { Failed, Links, passwordProblem } = await import("./parts");
const { entries, holders, summary } = await import("@/booking/history");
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
      `Answer by ${clocked(ANSWER_BY)}.`,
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
  expect(out).toContain("No digital ID? Ask at the hospital desk, open 8 am");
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
  const out = html(<Stop consent={consent()} reload={() => {}} done={() => {}} />);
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
    expect(html(<OwnerVisit data={given} reload={() => {}} />)).toContain(words);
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
  expect(rowOf(data("stopped"), []).answer).toBe("You stopped this visit.");
});
