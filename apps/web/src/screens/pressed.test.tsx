// What happens only after a press, when a page is left, or in the tab's title.
// There is no DOM: the handlers are caught as they are drawn, and the effects
// are run here.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { LiveError } from "@/live/http";

const page = vi.hoisted(() => ({
  yes: undefined as undefined | (() => void),
  no: undefined as undefined | (() => void),
  question: undefined as
    | undefined
    | {
        onSubmit?: (event: { preventDefault: () => void }) => unknown;
        yes?: { onClick?: () => void; type?: string };
      },
  effects: [] as (() => unknown)[],
  // What a state that starts as "" or false holds, when a test sets it.
  typed: undefined as string | undefined,
  flag: undefined as boolean | undefined,
  view: undefined as object | undefined,
  data: undefined as object | undefined,
  reauth: undefined as unknown as () => Promise<void>,
  demonstrate: undefined as unknown as (...args: unknown[]) => unknown,
}));
const wired = vi.hoisted(
  (): { gateway?: object; stopVisit?: (id?: string) => Promise<void> } => ({}),
);
// Who is signed in, and every sign-out.
const signed = vi.hoisted(
  (): { who: string | null; outs: (string | null)[] } => ({
    who: "meera",
    outs: [],
  }),
);

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useEffect: (effect: () => unknown) => void page.effects.push(effect),
    useState: (initial: unknown) => {
      if (initial === "" && page.typed !== undefined)
        return [page.typed, () => {}];
      if (initial === false && page.flag !== undefined)
        return [page.flag, () => {}];
      return react.useState(initial);
    },
  };
});
vi.mock("@/components/app/actions", () => ({
  Actions: ({
    yes,
    no,
  }: {
    yes?: { onClick?: () => void };
    no?: { onClick?: () => void };
  }) => {
    page.yes = yes?.onClick;
    page.no = no?.onClick;
    return null;
  },
}));
vi.mock("./parts", async (original) => ({
  ...(await original<typeof import("./parts")>()),
  Question: (props: NonNullable<typeof page.question>) => {
    page.question = props;
    return null;
  },
}));
vi.mock("./use", async (original) => ({
  ...(await original<typeof import("./use")>()),
  useLoad: () => ({ data: page.data, reload: () => {} }),
}));
vi.mock("@/api/browser", () => ({
  session: {
    now: () => Date.parse("2030-01-01T10:00:00Z"),
    who: () => signed.who,
    signOut: async () => {
      signed.outs.push(signed.who);
      signed.who = null;
    },
    practicePassword: () => undefined,
    practice: () => ({}),
    expired: () => false,
    reauth: () => page.reauth(),
  },
  booking: wired,
}));
vi.mock("@/booking/demonstration", async (original) => ({
  ...(await original<typeof import("@/booking/demonstration")>()),
  demonstrate: (...args: unknown[]) => page.demonstrate(...args),
}));
vi.mock("@/desk/session", async (original) => ({
  ...(await original<typeof import("@/desk/session")>()),
  createDesk: () => ({
    subscribe: () => () => {},
    state: () => ({ status: "in", practice: false, name: "Asha" }),
    get: async () => ({}),
  }),
}));
vi.mock("@/desk/view", async (original) => {
  const view = await original<typeof import("@/desk/view")>();
  return {
    ...view,
    homeView: (...args: Parameters<typeof view.homeView>) =>
      page.view ?? view.homeView(...args),
  };
});
vi.stubGlobal("window", {
  location: { origin: "http://page.test" },
  addEventListener: () => {},
});
vi.stubGlobal("document", { title: "" });
vi.stubGlobal("setInterval", () => 0);
vi.stubGlobal("location", {
  hash: "",
  replace(this: { hash: string }, url: string) {
    this.hash = url;
  },
});

const { OwnerVisit } = await import("./visit");
const { default: Stopped, Ask } = await import("./stopped");
const { default: Desk } = await import("./desk");
const { Share } = await import("./share");
const { load } = await import("@/developer/page");
const { default: Wallet, Stop, WalletSaidNo } = await import("./wallet");
const { GuestVisit } = await import("./guest");
const { createBooking } = await import("@/booking/app");
const { parse } = await import("@/route");

beforeEach(() => {
  page.effects = [];
  signed.who = "meera";
  signed.outs = [];
  page.typed = page.flag = page.view = page.data = page.question = undefined;
});

const settled = () => new Promise((done) => setTimeout(done, 0));
const runEffects = () => page.effects.splice(0).map((effect) => effect());

const html = (node: React.ReactElement) =>
  renderToStaticMarkup(node).replaceAll("\u00a0", " ");

const visit = (screen: string) =>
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
    op: { operation_ref: "r", state: "COMPLETED" },
    visit: {
      department: "cardiology",
      name: "Cardiology (heart)",
      slot: "2030-01-03T04:30:00Z",
      status: "BOOKED",
    },
  }) as never;

describe("right after a booking", () => {
  test("the confirmation says where and the phone, both made up", () => {
    html(<OwnerVisit data={visit("confirm")} reload={() => {}} />);
    page.yes!();
    const out = html(<OwnerVisit data={visit("booked")} reload={() => {}} />);
    expect(out).toContain("Your visit is booked");
    for (const text of [
      "Where",
      "Demo Hospital, 12 Sample Road",
      "Made-up address",
      "Phone",
      "000 000 0000",
      "Made-up number",
    ])
      expect(out).toContain(text);
  });
});

describe("see what gets stopped", () => {
  const event = { preventDefault: () => {} };

  test.each(["twice", "run-out"] as const)(
    "%s starts only after the password was accepted",
    async (kind) => {
      const done: string[] = [];
      const start = async () => void done.push("start");
      const submit = async (typed: string, accepted: boolean) => {
        page.typed = typed;
        page.reauth = async () => {
          done.push("password");
          if (!accepted) throw new Error("no");
        };
        html(<Ask kind={kind} start={start} />);
        // A press sends the form; it starts nothing by itself.
        expect(page.question!.yes).toMatchObject({ type: "submit" });
        expect(page.question!.yes!.onClick).toBeUndefined();
        await page.question!.onSubmit!(event);
      };
      await submit("", true);
      await submit("wrong", false);
      expect(done).toEqual(["password"]);
      await submit("right", true);
      expect(done).toEqual(["password", "password", "start"]);
    },
  );

  test.each(["too-much", "taken-back"] as const)(
    "%s shares nothing and starts at once",
    (kind) => {
      const start = vi.fn(async () => {});
      html(<Ask kind={kind} start={start} />);
      expect(page.question!.onSubmit).toBeUndefined();
      page.question!.yes!.onClick!();
      expect(start).toHaveBeenCalledOnce();
    },
  );

  test("leaving the page ends the running demonstration", async () => {
    let left: AbortSignal | undefined;
    page.demonstrate = (...args) => {
      left = args[3] as AbortSignal;
      return new Promise(() => {});
    };
    html(<Stopped kind="taken-back" />);
    const cleanups = runEffects();
    page.question!.yes!.onClick!();
    await settled();
    expect(left!.aborted).toBe(false);
    for (const cleanup of cleanups)
      if (typeof cleanup === "function") (cleanup as () => void)();
    expect(left!.aborted).toBe(true);
  });
});

describe("the desk's tab title", () => {
  const ticket = {
    ticket: "4B7E",
    department: "cardiology",
    slot: "2030-01-03T04:30:00Z",
    expires_at: "2030-01-02T04:30:00Z",
  };
  const title = () => {
    html(<Desk route={{ page: "desk" }} />);
    runEffects();
    return document.title.replaceAll("\u00a0", " ");
  };
  const loaded = (waiting: object[]) => ({
    waiting,
    next: null,
    counts: { waiting: waiting.length, booked: 0, refused: 0 },
  });

  test("while it loads", () => {
    document.title = "";
    expect(title()).toBe("Front desk - SvaGrant");
  });

  test("with no one waiting", () => {
    page.data = loaded([]);
    expect(title()).toBe("No one is waiting - SvaGrant");
  });

  test("on a ticket", () => {
    page.data = loaded([ticket]);
    page.view = { kind: "ticket", ticket };
    expect(title()).toBe("Ticket 4B7E: is the ID theirs? - SvaGrant");
  });

  test("before a refusal", () => {
    page.data = loaded([ticket]);
    page.view = { kind: "ticket", ticket };
    page.flag = true;
    expect(title()).toBe("Refuse ticket 4B7E? - SvaGrant");
  });
});

describe("the desk instead of a digital ID", () => {
  const desk = "No digital ID? Go to the hospital desk";
  const consent = (status: string) => ({
    request_id: "c",
    workflow_id: "w",
    service_id: "demo-hospital",
    audience: "demo-hospital",
    purpose: "patient_registration",
    requested_claims: ["full_name", "date_of_birth"],
    status,
    verifier_challenge_ref: "ref",
    expires_at: "2030-01-01T10:15:00Z",
  });

  // The gateway takes the choice only while the request is not answered.
  test.each([
    ["PENDING", true],
    ["APPROVED", false],
  ])("on the visit, %s: %s", (status, offered) => {
    const data = { ...(visit("who") as object), consent: consent(status) };
    const out = html(<OwnerVisit data={data as never} reload={() => {}} />);
    expect(out.includes(desk)).toBe(offered);
    expect(out).toContain("See what happened so far");
  });

  test.each([
    ["PENDING", [desk, "I don’t trust this request"]],
    ["APPROVED", ["I don’t trust this request"]],
  ])("on the question, %s", (status, labels) => {
    html(
      <Share
        consent={consent(status)}
        onShared={() => {}}
        onRefused={async () => {}}
      />,
    );
    const { links } = page.question as { links?: { label: string }[] };
    expect(links!.map((link) => link.label)).toEqual(labels);
  });
});

describe("the developer view's list of runs", () => {
  const made = (workflow_id: string, state: string) => ({
    workflow_id,
    subject_ref: "s",
    state,
    created_at: "2030-01-01T09:00:00Z",
  });
  const runs = async (bookings: object[], workflows: object[]) => {
    const asked = vi.fn(async () => bookings);
    wired.gateway = {
      workflows: async () => workflows,
      bookings: asked,
      trace: async () => ({
        state: "CANCELLED",
        calls: [],
        audit: [],
        receipts: [],
      }),
    };
    const found = await load("a");
    return {
      asked,
      words: found.runs.map((run) => run.detail.split(". ")[1]),
    };
  };

  test("calls a cancelled booking cancelled, with one read for all", async () => {
    const { asked, words } = await runs(
      [
        { workflow_id: "a", cancelled_at: "2030-01-01T09:30:00Z" },
        { workflow_id: "b", cancelled_at: null },
      ],
      [made("a", "CANCELLED"), made("b", "CANCELLED"), made("c", "CANCELLED")],
    );
    expect(words).toEqual(["Cancelled.", "Stopped.", "Stopped."]);
    expect(asked).toHaveBeenCalledOnce();
  });

  test("asks for no bookings when nothing is cancelled", async () => {
    const { asked } = await runs([], [made("a", "COMPLETED")]);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("no to a request", () => {
  const consent = (service_id: string, status: string) => ({
    request_id: "c",
    workflow_id: "w",
    service_id,
    audience: service_id,
    purpose:
      service_id === "demo-hospital"
        ? "patient_registration"
        : "attendant_registration",
    requested_claims: [
      "full_name",
      service_id === "demo-hospital" ? "date_of_birth" : "age_over_18",
    ],
    status,
    verifier_challenge_ref: "ref",
    expires_at: "2030-01-01T10:15:00Z",
  });

  // The real booking and wallet clients over a gateway that takes a no only
  // while the request is not answered.
  const server = (service: string, status: string) => {
    const posted: string[] = [];
    const operation =
      service === "demo-hospital" ? "book_appointment" : "issue_attendant_pass";
    const session = {
      epoch: () => 0,
      now: () => 0,
      wallet: async (path: string) => {
        if (path === "/v1/consents/pending")
          return { items: [consent(service, status)] };
        if (status === "APPROVED") throw new LiveError("CONFLICT");
        posted.push("rejected");
        return {};
      },
      gateway: async (path: string, body?: object) => {
        if (body) posted.push(path.replace("/api/v1/citizen", ""));
        return {
          workflow_id: "w",
          operations: [
            { operation, operation_ref: "op", state: "AWAITING_VERIFICATION" },
          ],
        };
      },
      asPerson: async (work: (current: object) => unknown) =>
        work({ profileId: "p", store: { lockSharing: async () => {} } }),
    } as unknown as Parameters<typeof createBooking>[0];
    Object.assign(wired, createBooking(session));
    return posted;
  };
  const ends = {
    "demo-hospital": "/workflows/w/cancel",
    "demo-attendant": "/operations/op/decline",
  };
  const press = async (side: "no" | "yes") => {
    const question = page.question as {
      no?: { onClick?: () => void };
      yes?: { onClick?: () => void };
    };
    question[side]!.onClick!();
    await settled();
  };

  const cases = [
    ["demo-hospital", "PENDING"],
    ["demo-hospital", "APPROVED"],
    ["demo-attendant", "PENDING"],
    ["demo-attendant", "APPROVED"],
  ] as const;
  const expected = (service: keyof typeof ends, status: string) => [
    ...(status === "PENDING" ? ["rejected"] : []),
    ends[service],
  ];

  test.each(cases)("on the wallet page, %s %s", async (service, status) => {
    const posted = server(service, status);
    page.data = {
      stopped: false,
      consent: consent(service, status),
      activity: [],
    };
    html(<Wallet route={{}} />);
    await press("no");
    expect(posted).toEqual(expected(service, status));
  });

  test.each(cases)("by Stop all sharing, %s %s", async (service, status) => {
    const posted = server(service, status);
    html(
      <Stop
        consent={consent(service, status)}
        reload={() => {}}
        done={() => {}}
      />,
    );
    await press("no");
    expect(posted).toEqual(expected(service, status));
  });

  // Also when the screen still held it as not answered.
  test.each([
    ["PENDING", "PENDING", false],
    ["APPROVED", "APPROVED", true],
    ["APPROVED", "PENDING", true],
  ])(
    "by Refuse only, %s shown as %s: an earlier try %s",
    async (status, shown, early) => {
      server("demo-attendant", status);
      const done = vi.fn();
      html(
        <Stop
          consent={consent("demo-attendant", shown)}
          reload={() => {}}
          done={done}
        />,
      );
      await press("yes");
      expect(done).toHaveBeenCalledWith(
        expect.objectContaining({ what: "said-no", early }),
      );
    },
  );

  test.each(["PENDING", "APPROVED"])(
    "by the invited person on their visit, %s",
    async (status) => {
      const posted = server("demo-attendant", status);
      const data = {
        owner: false,
        screen: "share",
        workflow: { workflow_id: "w" },
        op: { operation_ref: "op", state: "AWAITING_CONSENT" },
        consent: consent("demo-attendant", status),
      };
      html(<GuestVisit data={data as never} reload={() => {}} />);
      await press("no");
      expect(posted).toEqual(expected("demo-attendant", status));
    },
  );

  test.each([
    [
      "demo-hospital",
      "Your name and date of birth were not shared",
      "Your visit is not booked. The hospital keeps what you wrote about the visit.",
      "An earlier try may have reached the hospital.",
    ],
    [
      "demo-attendant",
      "Your name and age were not shared",
      "You have no pass. Their visit is still booked.",
      "An earlier try may have reached the pass desk.",
    ],
  ])("says what is known, %s", (service, title, text, earlier) => {
    const plain = html(<WalletSaidNo service={service} />);
    expect(plain).toContain(title);
    expect(plain).toContain(text);
    expect(plain).not.toContain("earlier try");
    const early = html(<WalletSaidNo service={service} early />);
    expect(early).toContain(">You said no</h1>");
    expect(early).toContain(`${text} ${earlier}`);
    expect(early).not.toContain("not shared");
  });
});

describe("switch to another person", () => {
  // The wallet as the address has it. The app gives each person a new one.
  const mount = () => {
    const route = parse(location.hash);
    if (route.page !== "wallet") throw new Error(location.hash);
    const out = html(<Wallet route={route} />);
    runEffects();
    return out;
  };

  test("signs the first one out, and not the one who signs in next", () => {
    location.hash = "#/wallet/switch";
    page.data = { stopped: false, activity: [] };
    mount();
    expect(signed.outs).toEqual(["meera"]);
    // The sign-in form, and nothing of the one who left.
    expect(page.question).toMatchObject({ title: "Open your ID wallet" });
    expect(location.hash).toBe("#/wallet");

    signed.who = "tara";
    mount();
    expect(signed.outs).toEqual(["meera"]);
  });

  test("with nobody signed in only tidies the address", () => {
    signed.who = null;
    location.hash = "#/wallet/switch";
    mount();
    expect(signed.outs).toEqual([]);
    expect(location.hash).toBe("#/wallet");
  });
});

test("a no at the last question is not carried to a second link", async () => {
  wired.gateway = { declineOperation: async () => {} };
  const data = (operation_ref: string, screen: string) =>
    ({
      owner: false,
      screen,
      workflow: { workflow_id: "w", expires_at: "2030-01-02T10:00:00Z" },
      grant: { expires_at: "2030-01-01T10:15:00Z" },
      op: { operation_ref, state: "CANCELLED" },
    }) as never;
  const checked = "The pass desk checked your name and age";
  html(<GuestVisit data={data("old", "confirm")} reload={() => {}} />);
  page.no!();
  await settled();
  const said = (ref: string) =>
    html(<GuestVisit data={data(ref, "said-no")} reload={() => {}} />);
  expect(said("old")).toContain(checked);
  expect(said("new")).not.toContain(checked);
});

test("stopping from the form waits for the new state before it goes there", async () => {
  // The old state would open the form again, which can no longer load.
  const order: string[] = [];
  wired.stopVisit = async () => void order.push("stopped");
  location.hash = "#/visits/w/stop";
  html(
    <OwnerVisit
      data={visit("form")}
      part="stop"
      reload={async () => {
        await settled();
        order.push(`new state, at ${location.hash}`);
      }}
    />,
  );
  page.question!.yes!.onClick!();
  await settled();
  await settled();
  await settled();
  expect(order).toEqual(["stopped", "new state, at #/visits/w/stop"]);
  expect(location.hash).toBe("#/visits/w");
});

test("taking the permission back stops the whole visit, and the agent with it", async () => {
  // Only withdrawn, the agent kept waiting, and no new visit could be started.
  const stopped: string[] = [];
  wired.stopVisit = async (id) => void stopped.push(id!);
  html(
    <OwnerVisit
      data={
        {
          ...(visit("form") as object),
          grant: { grant_id: "g", status: "ACTIVE" },
        } as Parameters<typeof OwnerVisit>[0]["data"]
      }
      part="take-back"
      reload={() => {}}
    />,
  );
  page.question!.yes!.onClick!();
  await settled();
  expect(stopped).toEqual(["w"]);
});
