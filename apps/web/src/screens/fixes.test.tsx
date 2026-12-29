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

const { OwnerVisit } = await import("./visit");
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
      `Answer by ${clock(GRANT_END)}.`,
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
