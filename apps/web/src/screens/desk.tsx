// The hospital's front desk (docs/design/make.mjs, "staff" and "sign in").
// What it shows of a person comes from the hospital and is dropped with the
// session.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronRight, List, Ticket, User } from "lucide-react";

import { setStaff } from "@/api/person";
import { Actions } from "@/components/app/actions";
import { ChoiceList, ChoiceRow } from "@/components/app/choice-list";
import { Field } from "@/components/app/field";
import { LoadingPage } from "@/components/app/loading";
import { Facts, Page, Panel, PanelBody } from "@/components/app/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { birth, clock, slotLong, when } from "@/booking/words";
import { createDesk } from "@/desk/session";
import {
  countsLine,
  department,
  homeView,
  statusWord,
  visitLine,
  visitTitle,
  type Counts,
  type Desk as DeskData,
  type Visit,
  type Waiting,
} from "@/desk/view";
import { cn } from "@/lib/utils";
import { codeOf } from "@/live/http";
import type { Route } from "@/route";

import { Note, Result } from "./parts";
import { practiceToken, SignIn } from "./desk-sign-in";
import { go, useLoad, useTitle } from "./use";

const desk = createDesk({
  fetch: (input, init) => fetch(input, init),
  origin: window.location.origin,
});

desk.subscribe(() => {
  const state = desk.state();
  setStaff(
    state.status === "in"
      ? {
          name: state.practice ? undefined : state.name,
          label: state.practice ? "Leave practice" : "Sign out",
          signOut: () => {
            void desk.signOut();
            location.hash = "#/desk";
          },
        }
      : null,
  );
});
// Only what a person does counts as use; the desk's own asking does not.
for (const type of ["pointerdown", "keydown"])
  window.addEventListener(type, desk.used, { capture: true });
window.addEventListener("visibilitychange", desk.check);
setInterval(desk.check, 5000);

const toDesk = { href: "#/desk", label: "Back to the desk" };

export default function Desk({
  route,
}: {
  route: Extract<Route, { page: "desk" }>;
}) {
  const state = useSyncExternalStore(desk.subscribe, desk.state, desk.state);
  if (route.part === "practice")
    return <OpenPractice open={state.status === "in"} />;
  // Gone with the session, so nothing of a person stays on the screen.
  if (state.status === "out") return <SignIn desk={desk} state={state} />;
  const practice = state.practice ? (
    <p className="mb-3">
      <strong className="font-medium">Practice desk.</strong> Everyone here is
      made up.
    </p>
  ) : undefined;
  if (route.part === "pass") return <CheckPass />;
  if (route.part === "visits")
    return route.id ? <OneVisit key={route.id} id={route.id} /> : <AllVisits />;
  return <Home notice={practice} practising={Boolean(practice)} />;
}

// One practice desk, however often the screen is drawn.
let opening: Promise<void> | null = null;

// The landing page's door: a practice desk, and no staff sign-in.
function OpenPractice({ open }: { open: boolean }) {
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  useTitle("Front desk");

  useEffect(() => {
    if (open) return location.replace("#/desk");
    opening ??= practiceToken()
      .then(desk.openPractice)
      .finally(() => {
        opening = null;
      });
    opening.catch(() => setFailed(true));
  }, [open, round]);

  if (failed)
    return (
      <Result
        icon="warn"
        title="We can’t open a practice desk right now"
        text="The demo does not answer. Nothing was changed."
        actions={{
          yes: {
            label: "Try again",
            onClick: () => {
              setFailed(false);
              setRound(round + 1);
            },
          },
        }}
      />
    );
  return <LoadingPage title="Front desk" what="Opening your practice desk." />;
}

function NoConnection({ since, retry }: { since?: number; retry: () => void }) {
  return (
    <Result
      icon="warn"
      title="We can’t reach the hospital system"
      text="Ask people to wait. Don’t register anyone until it is back."
      note={`If a ticket ends while they wait, they can start again.${
        since ? ` Last updated at ${clock(since)}.` : ""
      }`}
      actions={{ yes: { label: "Try again", onClick: retry } }}
    />
  );
}

type Outcome = "registered" | "refused" | "ended" | "lost";

// A page of the home screen, with its own tab title.
function DeskPage(props: React.ComponentProps<typeof Page>) {
  useTitle(props.title);
  return <Page {...props} />;
}

function DeskLoading() {
  const title = "Front desk";
  useTitle(title);
  return <LoadingPage title={title} what="Loading who is waiting." />;
}

function Home({
  notice,
  practising,
}: {
  notice?: React.ReactNode;
  practising: boolean;
}) {
  const updated = useRef<number>(undefined);
  const load = useLoad(
    async () => {
      const data = (await desk.get("/staff/desk")) as unknown as DeskData;
      updated.current = Date.now();
      return data;
    },
    "desk",
    10_000,
  );
  const [pinned, setPinned] = useState<Waiting>();
  const [typed, setTyped] = useState("");
  const [refusing, setRefusing] = useState(false);
  const [sending, setSending] = useState<"no" | "yes">();
  const [outcome, setOutcome] = useState<{ ticket: string; what: Outcome }>();
  // The answer the staff member last saw or caused. A screen that only the
  // server changed must not take the focus.
  const seen = useRef<DeskData>(undefined);
  const { data, error } = load;
  seen.current ??= data;
  const view = data && homeView(data.waiting, pinned, typed !== "");

  useEffect(() => {
    // Answered at another desk, or ran out, while nobody was answering it.
    if (
      pinned &&
      !sending &&
      !refusing &&
      !data?.waiting.some((item) => item.ticket === pinned.ticket)
    )
      setPinned(undefined);
  });

  const back = () => {
    seen.current = data;
    setOutcome(undefined);
    setRefusing(false);
    setPinned(undefined);
    setTyped("");
    void load.reload();
  };

  async function decide(ticket: string, approve: boolean) {
    if (sending) return;
    setSending(approve ? "yes" : "no");
    let what: Outcome = approve ? "registered" : "refused";
    try {
      await desk.post(`/staff/tickets/${ticket}/decision`, {
        outcome: approve ? "VERIFIED" : "REJECTED",
      });
    } catch (failure) {
      const code = codeOf(failure);
      if (code === "SESSION_ENDED" || code === "SWITCHED") return;
      what = ["TICKET_ENDED", "NOT_FOUND"].includes(code) ? "ended" : "lost";
    }
    setSending(undefined);
    setOutcome({ ticket, what });
  }

  if (outcome) return <Answered {...outcome} done={back} />;
  if (error)
    return <NoConnection since={updated.current} retry={load.reload} />;
  if (!data || !view) return <DeskLoading />;

  const quiet = data !== seen.current;
  const rows = (
    <>
      <ChoiceList>
        <ChoiceRow
          icon={Ticket}
          name="Check a pass"
          answer="For someone going in with a patient."
          href="#/desk/pass"
        />
      </ChoiceList>
      {data.next && view.kind !== "none" && (
        <ChoiceList>
          <ChoiceRow
            icon={User}
            name="Next visit"
            answer={`${visitTitle(data.next)}, ${slotLong(data.next.slot)}.`}
            href={`#/desk/visits/${data.next.visit_id}`}
          />
        </ChoiceList>
      )}
      <ChoiceList>
        <ChoiceRow
          icon={List}
          name="All visits"
          answer={countsLine(data.counts)}
          href="#/desk/visits"
        />
      </ChoiceList>
    </>
  );

  let screen: React.ReactNode;
  if (view.kind === "ticket") {
    const { ticket } = view;
    screen = refusing ? (
      <DeskPage
        title={`Refuse ticket ${ticket.ticket}?`}
        lead="The visit will not be booked. You can’t undo this."
        notice={notice}
      >
        <Panel>
          <PanelBody className="flex flex-col gap-4">
            <Actions
              sending={sending}
              no={{ label: "Go back", onClick: () => setRefusing(false) }}
              yes={{
                label: "Refuse the ticket",
                onClick: () => void decide(ticket.ticket, false),
              }}
            />
            <Note>They can ask for a new visit and get a new ticket.</Note>
          </PanelBody>
        </Panel>
      </DeskPage>
    ) : (
      <DeskPage
        title={`Ticket ${ticket.ticket}: is the ID theirs?`}
        lead={`Their phone must show ${ticket.ticket}. Look at the ID and the person. Don’t copy anything from it.`}
        notice={notice}
        back={{
          href: "#/desk",
          label:
            data.waiting.length > 1
              ? `Back to the ${data.waiting.length} people waiting`
              : "Back to the desk",
          onClick: () => {
            seen.current = data;
            setPinned(undefined);
          },
        }}
      >
        <Panel>
          <Facts
            items={[
              { label: "Department", value: department(ticket.department) },
              { label: "When", value: slotLong(ticket.slot) },
              {
                label: "Ticket ends",
                value: when(ticket.expires_at, Date.now()),
              },
            ]}
          />
          <PanelBody className="border-t">
            <Actions
              sending={sending}
              no={{
                label: "No, it’s not them",
                onClick: () => setRefusing(true),
              }}
              yes={{
                label: "Yes, register them",
                onClick: () => void decide(ticket.ticket, true),
              }}
            />
          </PanelBody>
        </Panel>
        {rows}
      </DeskPage>
    );
  } else if (view.kind === "which")
    screen = (
      <Which
        waiting={data.waiting}
        typed={typed}
        onType={setTyped}
        notice={notice}
        pick={(ticket) => {
          seen.current = data;
          setTyped("");
          setPinned(ticket);
        }}
      >
        {rows}
      </Which>
    );
  else
    screen = (
      <DeskPage
        title="No one is waiting"
        lead="You don’t need to do anything."
        notice={notice}
      >
        {practising && (
          <Panel>
            <PanelBody className="flex flex-col gap-4">
              <p>
                To get a ticket, book a visit as Meera and choose “No digital
                ID?”
              </p>
              <Actions
                no={{ label: "Book a visit as Meera", href: "#/start" }}
              />
            </PanelBody>
          </Panel>
        )}
        {data.next && <NextVisit visit={data.next} />}
        {rows}
      </DeskPage>
    );
  return <div data-quiet={quiet}>{screen}</div>;
}

export function Which({
  waiting,
  typed,
  onType,
  pick,
  notice,
  children,
}: {
  waiting: Waiting[];
  typed: string;
  onType: (value: string) => void;
  pick: (ticket: Waiting) => void;
  notice?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [unknown, setUnknown] = useState(false);
  const title = "Which ticket is on their phone?";
  useTitle(title);
  const find = (event: React.FormEvent) => {
    event.preventDefault();
    const found = waiting.find(
      (item) => item.ticket === typed.trim().toUpperCase(),
    );
    if (found) pick(found);
    else setUnknown(true);
  };
  return (
    <Page
      title={title}
      lead={
        waiting.length === 1
          ? "1 person is waiting."
          : `${waiting.length} people are waiting.`
      }
      notice={notice}
    >
      <Panel>
        <PanelBody>
          <form onSubmit={find} noValidate className="flex flex-col gap-4">
            <Field
              label="Type the ticket"
              error={
                unknown
                  ? "No one is waiting with this ticket. Is it a pass? Use “Check a pass”."
                  : undefined
              }
            >
              {(control) => (
                <Input
                  {...control}
                  autoComplete="off"
                  autoCapitalize="characters"
                  maxLength={16}
                  value={typed}
                  onChange={(event) => {
                    setUnknown(false);
                    onType(event.target.value);
                  }}
                />
              )}
            </Field>
            <Actions yes={{ label: "Find it", type: "submit" }} />
          </form>
        </PanelBody>
      </Panel>
      {children}
    </Page>
  );
}

const visitFacts = (visit: Visit, born?: string | null) => [
  ...(born ? [{ label: "Date of birth", value: birth(born) }] : []),
  { label: "Department", value: department(visit.department) },
  {
    label: "Checked with",
    value:
      visit.checked_with === "DIGITAL_ID"
        ? "Digital ID"
        : visit.checked_with === "STAFF"
          ? "Hospital staff"
          : "Not checked",
  },
];

// The date of birth is asked for once, for the visit on screen.
function NextVisit({ visit }: { visit: Visit }) {
  const [born, setBorn] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    desk.get(`/staff/visits/${visit.visit_id}`).then(
      (found) =>
        gone ||
        setBorn(String((found.date_of_birth as string | undefined) ?? "")),
      () => {},
    );
    return () => {
      gone = true;
    };
  }, [visit.visit_id]);
  return (
    <Panel aria-labelledby="next-visit">
      <h2
        id="next-visit"
        className="px-4 pt-5 text-head font-medium min-[760px]:px-6"
      >
        Next visit
      </h2>
      <Facts
        items={[
          { label: "Patient", value: visitTitle(visit) },
          { label: "When", value: slotLong(visit.slot) },
          ...visitFacts(visit, born),
        ]}
      />
    </Panel>
  );
}

export function Answered({
  ticket,
  what,
  done,
}: {
  ticket: string;
  what: Outcome;
  done: () => void;
}) {
  const [icon, title, text, note] = (
    {
      registered: [
        "ok",
        `Ticket ${ticket} is registered`,
        "Ask them to say yes to the visit on their phone now.",
        "Until then the list shows “Checked”. No name was stored.",
      ],
      refused: [
        "no",
        `Ticket ${ticket} is refused`,
        "Nothing was booked.",
        "They can ask for a new visit and get a new ticket.",
      ],
      ended: [
        "no",
        `Ticket ${ticket} has ended`,
        "It ran out, or it was answered at another desk.",
        "Look at “All visits” before you ask the person to start again.",
      ],
      lost: [
        "warn",
        "We did not get an answer",
        "Your answer for this ticket may or may not have arrived.",
        "Look at “All visits” before you register anyone again.",
      ],
    } as const
  )[what];
  return (
    <Result
      icon={icon}
      title={title}
      text={text}
      note={note}
      actions={{ yes: { label: "Done", onClick: done } }}
    />
  );
}

const filters = ["all", "waiting", "booked", "refused"] as const;
const filterWord = {
  all: "All",
  waiting: "Waiting",
  booked: "Booked",
  refused: "Refused",
};

interface Listed {
  items: Visit[];
  next_cursor: string | null;
  counts: Counts;
}

function AllVisits() {
  const [status, setStatus] = useState<(typeof filters)[number]>("all");
  const [q, setQ] = useState("");
  const [pages, setPages] = useState(1);
  const updated = useRef<number>(undefined);
  const load = useLoad(
    async () => {
      const items: Visit[] = [];
      let cursor: string | null = "";
      let answer!: Listed;
      for (let page = 0; page < pages && cursor !== null; page++) {
        const query = new URLSearchParams({
          status,
          ...(q.trim() ? { q: q.trim() } : {}),
          ...(cursor ? { cursor } : {}),
        });
        answer = (await desk.get(
          `/staff/visits?${query}`,
        )) as unknown as Listed;
        items.push(...answer.items);
        cursor = answer.next_cursor;
      }
      updated.current = Date.now();
      return { items, more: cursor !== null, counts: answer.counts, q };
    },
    "desk-visits",
    30_000,
  );
  // Asks again once the typing pauses; the list stays meanwhile.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const timer = setTimeout(() => void load.reload(), 300);
    return () => clearTimeout(timer);
  }, [status, q, pages]);
  useTitle("All visits");

  const { data, error } = load;
  if (error)
    return <NoConnection since={updated.current} retry={load.reload} />;
  if (!data)
    return <LoadingPage title="All visits" what="Loading the list." rows={4} />;
  const { counts } = data;
  const total = {
    ...counts,
    all: counts.waiting + counts.booked + counts.refused,
  };
  return (
    <Page
      title="All visits"
      lead="Waiting first, then the soonest."
      back={toDesk}
    >
      <Field label="Find a ticket or a name">
        {(control) => (
          <Input
            {...control}
            type="search"
            autoComplete="off"
            maxLength={64}
            value={q}
            onChange={(event) => {
              setPages(1);
              setQ(event.target.value);
            }}
          />
        )}
      </Field>
      <div role="group" aria-label="Show" className="flex flex-wrap gap-2">
        {filters.map((item) => (
          <Button
            key={item}
            size="app"
            variant="outline"
            aria-pressed={status === item}
            className={cn(
              "px-4",
              status === item && "border-foreground bg-muted",
            )}
            onClick={() => {
              setPages(1);
              setStatus(item);
            }}
          >
            {filterWord[item]} {total[item]}
          </Button>
        ))}
      </div>
      {data.items.length ? (
        <ChoiceList>
          {data.items.map((visit) => (
            <li key={visit.visit_id}>
              <a
                href={`#/desk/visits/${visit.visit_id}`}
                className="grid min-h-21 grid-cols-[minmax(0,1fr)_auto_22px] items-center gap-4 p-4 hover:bg-muted focus-visible:-outline-offset-2 min-[760px]:px-6"
              >
                <span className="min-w-0">
                  <span className="block text-head font-medium">
                    {visitTitle(visit)}
                  </span>
                  <span className="block text-muted-foreground">
                    {visitLine(visit)}
                  </span>
                </span>
                <span>{statusWord[visit.status]}</span>
                <ChevronRight size={22} aria-hidden="true" />
              </a>
            </li>
          ))}
        </ChoiceList>
      ) : (
        <Panel>
          <PanelBody className="flex flex-col gap-4">
            <div role="status">
              <h2 className="text-head font-medium">
                {data.q ? `Nothing found for “${data.q}”` : "No visits here"}
              </h2>
              {data.q && (
                <p className="mt-1">
                  Check the ticket on the person’s phone. A visit checked by
                  staff has no name, so search for its ticket.
                </p>
              )}
            </div>
            <Actions
              no={{
                label: "Show all visits",
                onClick: () => {
                  setQ("");
                  setStatus("all");
                },
              }}
            />
          </PanelBody>
        </Panel>
      )}
      {data.more && (
        <Actions
          no={{ label: "Show more", onClick: () => setPages(pages + 1) }}
        />
      )}
    </Page>
  );
}

function OneVisit({ id }: { id: string }) {
  const updated = useRef<number>(undefined);
  const load = useLoad(
    async () => {
      const found = await desk.get(`/staff/visits/${encodeURIComponent(id)}`);
      updated.current = Date.now();
      return found as unknown as Visit & { date_of_birth: string | null };
    },
    `desk-visit-${id}`,
    5 * 60_000,
  );
  // The reason is asked for only when staff say so.
  const [reason, setReason] = useState<string>();
  const [asking, setAsking] = useState(false);
  const { data, error } = load;
  useTitle(data ? visitTitle(data) : "One moment");
  if (error === "NOT_FOUND")
    return (
      <Result
        icon="no"
        title="That visit is not on this desk"
        text="It may have ended. Nothing was changed."
        actions={{ yes: { label: "All visits", href: "#/desk/visits" } }}
      />
    );
  if (error)
    return <NoConnection since={updated.current} retry={load.reload} />;
  if (!data)
    return <LoadingPage title="One moment" what="Loading the visit." />;

  const lead = {
    WAITING: "Waiting for",
    CHECKED: "Checked. They still have to say yes on their phone. For",
    BOOKED: "Booked for",
    REFUSED: "Refused. Nothing was booked for",
    CANCELLED: "The patient cancelled. Nothing is booked for",
  }[data.status];
  const show = async () => {
    setAsking(true);
    try {
      const answer = await desk.get(`/staff/visits/${data.visit_id}/reason`);
      setReason(
        String((answer.reason as string | undefined) ?? "") || "None given",
      );
    } catch {
      setReason("Did not load. Press again later.");
    }
  };
  return (
    <Page
      title={visitTitle(data)}
      lead={`${lead} ${slotLong(data.slot)}.`}
      back={{ href: "#/desk/visits", label: "Back to all visits" }}
    >
      <Panel>
        <Facts
          items={[
            ...visitFacts(data, data.date_of_birth),
            {
              label: "Reason",
              value: reason ?? (
                <Button
                  size="app"
                  variant="outline"
                  aria-expanded={false}
                  disabled={asking}
                  onClick={() => void show()}
                >
                  Show reason
                </Button>
              ),
            },
          ]}
        />
      </Panel>
      <Note>
        The hospital never gets an ID number, address, gender or home state.
      </Note>
    </Page>
  );
}

function CheckPass() {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [answer, setAnswer] = useState<{ code: string; valid: boolean }>();
  const title = "Check a pass";
  useTitle(title);

  async function check(event: React.FormEvent) {
    event.preventDefault();
    const pass = code.trim().toUpperCase();
    if (busy) return;
    if (!pass) return setProblem("Type the code first.");
    setBusy(true);
    setProblem(undefined);
    try {
      const found = await desk.post("/staff/passes/check", { pass_code: pass });
      setAnswer({ code: pass, valid: found.valid === true });
    } catch (failure) {
      const reason = codeOf(failure);
      if (reason === "SESSION_ENDED" || reason === "SWITCHED") return;
      setProblem(
        reason === "RATE_LIMITED"
          ? "Too many tries. Wait a minute, then try again."
          : "We can’t check passes right now. Try again.",
      );
    }
    setBusy(false);
  }
  const again = () => {
    setAnswer(undefined);
    setCode("");
  };

  if (answer?.valid)
    return (
      <Result
        icon="ok"
        title={`Pass ${answer.code} is good`}
        text="One person may go in with one patient."
        note="Ask them to show the code on their own phone. Ask which patient they are with. The pass does not say, to keep the visit private."
        actions={{
          no: { label: "Back to the desk", href: "#/desk" },
          yes: { label: "Check another", onClick: again },
        }}
      />
    );
  if (answer)
    return (
      <Result
        icon="no"
        title={`There is no pass ${answer.code}`}
        text="Check the code on the person’s phone."
        note="It may have ended, or it was never made."
        actions={{
          no: { label: "Back to the desk", onClick: () => go("#/desk") },
          yes: { label: "Try again", onClick: () => setAnswer(undefined) },
        }}
      />
    );
  return (
    <Page
      title={title}
      lead="The person shows a code on their phone."
      back={toDesk}
    >
      <Panel>
        <PanelBody>
          <form onSubmit={check} noValidate className="flex flex-col gap-4">
            <Field label="Type the code" error={problem}>
              {(control) => (
                <Input
                  {...control}
                  autoComplete="off"
                  autoCapitalize="characters"
                  maxLength={16}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
              )}
            </Field>
            <Actions
              sending={busy ? "yes" : undefined}
              yes={{ label: "Check it", type: "submit" }}
            />
          </form>
        </PanelBody>
      </Panel>
    </Page>
  );
}
