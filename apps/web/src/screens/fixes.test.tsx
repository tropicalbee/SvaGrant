// What the screens say, rendered to text with sample data.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

import { clock } from "@/booking/words";

vi.mock("@/api/browser", () => ({
  session: {
    now: () => Date.parse("2030-01-01T10:00:00Z"),
    who: () => "meera",
    practicePassword: () => undefined,
    practice: () => null,
  },
  booking: {},
}));

const { Form, loadForm, OwnerVisit } = await import("./visit");
const { Companion } = await import("./add");
const { LinkEnded, SaidNo } = await import("./guest");
const { backTo } = await import("./so-far");
const { GuestVisit } = await import("./guest");
const { rowOf } = await import("./visits");
const { Failed, Loaded, passwordProblem, wrongPassword } = await import(
  "./parts"
);

const GRANT_END = "2030-01-01T10:15:00Z";
const WORKFLOW_END = "2030-01-02T10:00:00Z";
const data = (screen: string, more: object = {}) =>
  ({
    owner: true,
    screen,
    workflow: {
      workflow_id: "w",
      subject_ref: "s",
      created_at: "2030-01-01T10:00:00Z",
      expires_at: WORKFLOW_END,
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
  }) as never;

describe("a deadline is when the permission ends, not the visit", () => {
  test.each([
    ["confirm", {}, "until"],
    ["ticket", { desk_ticket: "4B7E" }, "before today,"],
  ])("%s", (screen, more, words) => {
    const html = renderToStaticMarkup(
      <OwnerVisit data={data(screen, more)} reload={() => {}} />,
    );
    expect(html).toContain(`${words} ${clock(GRANT_END)}`);
    expect(html).not.toContain("tomorrow");
  });

  test("the invited person's confirm", () => {
    const guest = { ...(data("confirm") as object), owner: false } as never;
    const html = renderToStaticMarkup(
      <GuestVisit data={guest} reload={() => {}} />,
    );
    expect(html).toContain(`until ${clock(GRANT_END)}`);
  });

  test("the list of visits", () => {
    expect(rowOf(data("confirm"), []).answer).toBe(
      `Needs your answer by ${clock(GRANT_END)}.`,
    );
  });
});

describe("a time the hospital would not book", () => {
  const options = {
    token: "t",
    slots: ["2030-01-04T04:30:00Z"],
    departments: [
      { id: "general", name: "General medicine" },
      { id: "cardiology", name: "Cardiology (heart)" },
    ],
  };
  const answer = { sending: undefined } as never;
  const form = (
    slot: string,
    status: string,
    reason?: string | null,
  ) => {
    const given = data("form") as unknown as { visit: object };
    return renderToStaticMarkup(
      <Form
        data={{ ...given, visit: { ...given.visit, slot, status } } as never}
        answer={answer}
        reload={() => {}}
        loaded={{ options, reason }}
      />,
    ).replaceAll("\u00a0", " ");
  };

  test.each([
    [
      "2030-01-03T04:30:00Z",
      "Thursday 3 January, 10:00 am was just taken. Choose another time.",
    ],
    [
      "2029-12-31T04:30:00Z",
      "Monday 31 December, 10:00 am has passed. Choose another time.",
    ],
  ])("asks again for %s, with the old department", (slot, words) => {
    const html = form(slot, "NOT_BOOKED");
    expect(html).toContain(words);
    expect(html).toMatch(/value="cardiology" selected/);
    expect(html).toMatch(/value="" selected="">Choose a time/);
    expect(html).toContain("Step 2 of 4");
  });

  test("the first time asks without a complaint", () => {
    const html = form("2030-01-03T04:30:00Z", "ASKED");
    expect(html).toContain("Step 2 of 4");
    expect(html).not.toContain("Choose another time");
    expect(html).toMatch(/value="" selected="">Choose a department/);
  });

  const UNREAD = "Your earlier reason could not be loaded.";
  const LOST = "2030-01-03T04:30:00Z";

  test("keeps the reason she gave before", () => {
    const html = form(LOST, "NOT_BOOKED", "Chest pain");
    expect(html).toContain(">Chest pain</textarea>");
    expect(html).not.toContain(UNREAD);
  });

  test("says when the reason she gave before cannot be read", () => {
    expect(form(LOST, "NOT_BOOKED", null)).toContain(UNREAD);
    expect(form(LOST, "NOT_BOOKED", "")).not.toContain(UNREAD);
  });

  test("the reason is read with the form, and a failure is not an empty one", async () => {
    const { booking } = await import("@/api/browser");
    const reason = vi.fn(async () => "Chest pain");
    Object.assign(booking, { form: async () => options, reason });
    expect(await loadForm("w", true)).toEqual({
      options,
      reason: "Chest pain",
    });
    reason.mockRejectedValueOnce(new Error("no answer"));
    expect(await loadForm("w", true)).toEqual({ options, reason: null });
    reason.mockClear();
    expect((await loadForm("w", false)).reason).toBeUndefined();
    expect(reason).not.toHaveBeenCalled();
  });

  test("the list asks for an answer and does not say it is being booked", () => {
    const answer = rowOf(data("form"), []).answer;
    expect(answer).toContain("Needs your answer by");
    expect(answer).not.toContain("Booking");
  });
});

describe("a pass that was not made", () => {
  const DESK = "At the hospital, ask the desk if ";
  const owner = (pass?: string, link?: string) =>
    data("booked", {
      operations: [
        { operation: "book_appointment", state: "COMPLETED" },
        ...(pass
          ? [{ operation: "issue_attendant_pass", state: pass }]
          : []),
      ],
      invitation: link
        ? { status: link, expires_at: "2030-01-01T09:00:00Z" }
        : null,
    });
  const shown = (given: never, inline: boolean) =>
    renderToStaticMarkup(<Companion data={given} inline={inline} />);

  test.each([
    ["FAILED", "ACCEPTED", "No pass was made."],
    ["EXPIRED", "ACCEPTED", "Time ran out before the pass was made."],
    ["EXPIRED", "EXPIRED", "Time ran out before the pass was made."],
  ])("%s with a %s link offers no new link", (pass, link, words) => {
    for (const inline of [true, false]) {
      const html = shown(owner(pass, link), inline);
      expect(html).toContain(words);
      expect(html).toContain(DESK);
      expect(html).not.toMatch(
        /Ask someone else|Make a new link|make a link|No one used it/,
      );
    }
  });

  test("an unused link that ran out can be made again", () => {
    const html = shown(owner(undefined, "EXPIRED"), true);
    expect(html).toContain("No one used it.");
    expect(html).toContain("Make a new link");
    expect(html).not.toContain(DESK);
    expect(shown(owner(undefined, "EXPIRED"), false)).toContain("make a link");
  });

  test("after a no, someone else can be asked", () => {
    expect(shown(owner("CANCELLED", "ACCEPTED"), true)).toContain(
      "Ask someone else",
    );
  });

  test("no button to add someone once the server would refuse", () => {
    const booked = (pass?: object) => {
      const given = owner() as unknown as { workflow: object };
      return renderToStaticMarkup(
        <OwnerVisit
          data={{ ...given, workflow: { ...given.workflow, ...pass } } as never}
          reload={() => {}}
        />,
      );
    };
    expect(booked()).toContain("Add someone coming with me");
    expect(booked({ expires_at: "2030-01-01T09:00:00Z" })).not.toContain(
      "Add someone coming with me",
    );
  });

  const guest = (screen: string, state: string) =>
    renderToStaticMarkup(
      <GuestVisit
        data={
          {
            ...(data(screen) as object),
            owner: false,
            op: { operation_ref: "r", state },
          } as never
        }
        reload={() => {}}
      />,
    );

  test("the invited person is not sent back for a link that cannot be made", () => {
    const html = guest("link-ended", "EXPIRED");
    expect(html).toContain("Time ran out");
    expect(html).toContain(DESK);
    expect(html).not.toContain("new one");
  });

  test("a no after the check does not say nothing was sent", () => {
    const html = guest("said-no", "READY_FOR_EXECUTION");
    expect(html).toContain("No pass was made.");
    expect(html).not.toContain("Nothing of yours was sent");
  });

  test.each([
    ["not-accepted", "You did not get a pass."],
    ["link-ended", "Time ran out. You have no pass."],
  ])("the invited person's list says %s", (screen, words) => {
    const given = { ...(data(screen) as object), owner: false } as never;
    expect(rowOf(given, []).answer).toBe(words);
  });
});

describe("what is said about the other person's link", () => {
  const along = (pass: string | undefined, link: string) =>
    renderToStaticMarkup(
      <Companion
        inline
        data={data("booked", {
          operations: pass
            ? [{ operation: "issue_attendant_pass", state: pass }]
            : [],
          invitation: { status: link, expires_at: "2030-01-01T12:00:00Z" },
        })}
      />,
    );

  test.each([
    ["ACTIVE", "Their pass is not made yet."],
    ["AWAITING_OPERATION_APPROVAL", "Their pass is not made yet."],
    ["EXECUTING", "Their pass is not made yet."],
  ])("an opened link, pass %s", (pass, words) => {
    const html = along(pass, "ACCEPTED");
    expect(html).toContain("They opened your link.");
    expect(html).toContain(words);
    expect(html).not.toMatch(/Not answered|works until|Stop this link/);
  });

  test("a link nobody opened, also after an earlier no", () => {
    for (const pass of [undefined, "CANCELLED"]) {
      const html = along(pass, "APPROVED");
      expect(html).toContain("Not answered yet.");
      expect(html).toContain("Your link works until");
    }
  });

  test("a no seen later claims nothing about what was sent", () => {
    const html = renderToStaticMarkup(<SaidNo />);
    expect(html).toContain("You have no pass.");
    expect(html).not.toContain("Nothing of yours was sent");
    expect(renderToStaticMarkup(<SaidNo untold />)).toContain(
      "Nothing of yours was sent",
    );
  });

  test("a link that does not open promises no new one", () => {
    const html = renderToStaticMarkup(<LinkEnded />);
    expect(html).toContain("We cannot open this link");
    expect(html).toContain("tell the person who sent it");
    expect(html).not.toContain("new one");
  });
});

describe("an ended visit has no question to go back to", () => {
  test.each(["booked", "stopped", "expired", "failed", "desk-no"])(
    "%s",
    (screen) => {
      expect(backTo(screen as never)).toBe("Back to your visit");
      const html = renderToStaticMarkup(
        <OwnerVisit data={data(screen)} part="stop" reload={() => {}} />,
      );
      expect(html).not.toContain("Stop this visit?");
      expect(html).not.toContain("Back to the question");
    },
  );

  test("a question keeps its way back, and can still be stopped", () => {
    expect(backTo("confirm")).toBe("Back to the question");
    expect(
      renderToStaticMarkup(
        <OwnerVisit data={data("confirm")} part="stop" reload={() => {}} />,
      ),
    ).toContain("Stop this visit?");
  });
});

describe("while the service has not answered", () => {
  const shown = (screen: string, part?: "stop" | "agent") =>
    renderToStaticMarkup(
      <OwnerVisit data={data(screen)} part={part} reload={() => {}} />,
    );

  test.each(["booking", "unsure"])("%s: nothing is offered to stop", (screen) => {
    expect(shown(screen, "stop")).not.toContain("Nothing will be booked");
    const agent = shown(screen, "agent");
    expect(agent).toContain(
      screen === "unsure"
        ? "We don’t know yet if it has booked."
        : "It is booking one visit.",
    );
    expect(agent).not.toContain("It has not booked anything yet");
    expect(agent).not.toContain("Take it back");
  });

  test("before it is sent, the permission can still be taken back", () => {
    const agent = shown("confirm", "agent");
    expect(agent).toContain("It has not booked anything yet");
    expect(agent).toContain("Take it back");
  });

  test("the invited person's list says it is not known", () => {
    const given = { ...(data("unsure") as object), owner: false } as never;
    expect(rowOf(given, []).answer).toBe(
      "We don’t know yet if you have your pass.",
    );
  });
});

describe("what went wrong is what is said", () => {
  test.each([
    ["CONNECTION_LOST", "internet connection"],
    ["RATE_LIMITED", "Too many tries"],
    ["DEMO_BUSY", "busy"],
    ["LOCAL_WALLET", "wallet did not open"],
    ["CREDENTIAL_FAILED", "did not work"],
  ])("%s is not a wrong password", (code, words) => {
    expect(passwordProblem(code)).not.toBe(wrongPassword);
    expect(passwordProblem(code)).toContain(words);
  });

  test("only AUTHENTICATION_FAILED is", () => {
    expect(passwordProblem("AUTHENTICATION_FAILED")).toBe(wrongPassword);
  });

  const failed = (code: string, service?: "demo-attendant") =>
    renderToStaticMarkup(
      <Failed
        answer={{ failed: code, reset: () => {} }}
        service={service}
      />,
    );

  test("details that may have arrived: nothing is claimed", () => {
    const html = failed("PRESENTATION_FAILED");
    expect(html).toContain("We did not get an answer");
    expect(html).not.toContain("nothing changed");
  });

  test.each([
    [undefined, "The hospital", "your name and date of birth"],
    ["demo-attendant" as const, "The pass desk", "you are 18 or older"],
  ])("a refused credential was received (%s)", (service, name, got) => {
    const html = failed("REJECTED", service);
    expect(html).toContain(`${name} could not accept your digital ID`);
    expect(html).toContain("It did receive");
    expect(html).toContain(got);
    expect(html).not.toContain("nothing changed");
  });

  test("a slow load says nothing was saved", () => {
    const html = renderToStaticMarkup(
      <Loaded
        load={{ slow: true } as never}
        title="Your visits"
        what="Loading."
      >
        {() => null}
      </Loaded>,
    );
    expect(html).toContain("waiting for an answer from the server");
    expect(html).not.toContain("saved");
  });
});

test("the landing page shows no codes outside the developer section", async () => {
  const { Features } = await import("@/components/features");
  const html = renderToStaticMarkup(<Features />);
  expect(html).not.toMatch(
    /book_appointment|VALIDATION_ERROR|GRANT_|SUBJECT_MISMATCH|assisted_unverified|\b(iss|aud|alg|jti)\b|422/,
  );
});
