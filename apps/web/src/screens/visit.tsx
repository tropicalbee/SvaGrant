// The owner's visit: one question at a time, taken from what the server says.
import { useEffect, useState } from "react";
import { CalendarPlus, CircleAlert } from "lucide-react";

import { booking, session } from "@/api/browser";
import { ANSWER_LOST } from "@/api/checks";
import { BOOK } from "@/api/gateway";
import { names } from "@/api/session";
import { Actions } from "@/components/app/actions";
import { Field, Select } from "@/components/app/field";
import { LoadingPage } from "@/components/app/loading";
import { Facts, Page, Panel, PanelBody, Split } from "@/components/app/page";
import { Waiting } from "@/components/app/result-panel";
import type { VisitData } from "@/booking/app";
import {
  answerBy,
  atService,
  canInvite,
  companion,
  ended,
} from "@/booking/state";
import { saveCalendarFile } from "@/booking/calendar";
import {
  clock,
  day,
  deskHours,
  HOSPITAL_ADDRESS,
  HOSPITAL_PHONE,
  shortDepartment,
  slotLong,
  slotShort,
  time,
  when,
  withDay,
} from "@/booking/words";
import { codeOf } from "@/live/http";
import type { Route } from "@/route";

import {
  AskAgain,
  Failed,
  Gets,
  Links,
  Note,
  Question,
  Result,
  Slow,
  boxed,
  openWallet,
  waitsForSharing,
} from "./parts";
import { Companion } from "./add";
import { SoFar } from "./so-far";
import { go, useAnswer, useNarrow, useTitle, type Answering } from "./use";

type Owner = Extract<VisitData, { owner: true }>;
type Props = {
  data: Owner;
  answer: Answering;
  reload: () => void | Promise<void>;
};

// Said once, in the tab that pressed yes.
const bookedHere = new Set<string>();

const soFar = (id: string) => ({
  label: "See what happened so far",
  href: `#/visits/${id}/so-far`,
});
const myVisits = { yes: { label: "Go to my visits", href: "#/visits" } };
// What a booked visit says, wherever it is shown.
const arrive = "When you arrive, say your name at the hospital desk.";
const change = "To change the day, cancel this visit and book a new one.";
const toVisits = { href: "#/visits", label: "Back to your visits" };

export function facts(data: Owner) {
  const visit = data.visit;
  return visit
    ? [
        { label: "Hospital", value: "Demo Hospital" },
        { label: "Day", value: day(visit.slot) },
        { label: "Time", value: time(visit.slot) },
      ]
    : [{ label: "Hospital", value: "Demo Hospital" }];
}

export function AnswerFailed({
  part,
  answer,
  cancel,
}: {
  part?: Extract<Route, { page: "visits" }>["part"];
  answer: Parameters<typeof Failed>[0]["answer"];
  cancel: () => void;
}) {
  if (part !== "cancel" || !ANSWER_LOST.includes(answer.failed ?? ""))
    return <Failed answer={answer} />;
  return (
    <Result
      icon="warn"
      title="We don’t know yet if your visit is cancelled"
      text="Check your internet connection, then try again."
      note="It is safe to try again."
      actions={{ yes: { label: "Try again", onClick: cancel } }}
    />
  );
}

export function OwnerVisit({
  data,
  part,
  reload,
}: {
  data: Owner;
  part?: Extract<Route, { page: "visits" }>["part"];
  reload: () => void | Promise<void>;
}) {
  const answer = useAnswer();
  const props = { data, answer, reload };
  const id = data.workflow.workflow_id;
  // A visit whose time has passed cannot be cancelled.
  const mayCancel =
    Boolean(data.visit) && Date.parse(data.visit!.slot) > session.now();
  const cancel = () =>
    void answer.run("yes", async () => {
      try {
        await booking.cancelVisit(id);
      } finally {
        await reload();
      }
      go(`#/visits/${id}`);
    });
  if (answer.waiting)
    return <AskAgain answer={answer} name={names[session.who() ?? "meera"]} />;
  // Before any other screen: it must never read as booked or as cancelled.
  if (data.screen === "cancel-unfinished")
    return (
      <Unfinished
        again={cancel}
        failed={Boolean(answer.failed)}
        sending={answer.sending}
      />
    );
  if (answer.failed)
    return <AnswerFailed part={part} answer={answer} cancel={cancel} />;
  if (part === "cancel" && data.screen === "booked" && mayCancel)
    return <Cancel data={data} answer={answer} yes={cancel} />;
  if (part === "change" && ["confirm", "desk-yes"].includes(data.screen))
    return <Form {...props} change />;
  if (part === "agent") return <Agent {...props} />;
  // Asked first; an old address falls through to the screens below.
  if (part === "take-back")
    return mayTakeBack(data) ? <TakeBack {...props} /> : <Agent {...props} />;
  if (part === "stop-link" && data.workflow.invitation?.status === "APPROVED")
    return <StopLink {...props} />;
  if (part === "so-far") return <SoFar data={data} />;
  if (part === "add" && data.screen !== "cancelled")
    return <Companion data={data} />;
  // The address can outlive the question, as after the browser's back button.
  if (part === "stop" && !ended(data.screen) && !atService(data.screen))
    return <Stop {...props} />;
  // Not after the booking: the ticket says the visit is not booked yet.
  if (
    part === "ticket" &&
    data.workflow.desk_ticket &&
    !ended(data.screen) &&
    !atService(data.screen)
  )
    return <Ticket data={data} />;

  switch (data.screen) {
    case "permission":
      return <Permission {...props} />;
    case "form":
      return <Form {...props} />;
    case "who":
      return (
        <Page
          title="The hospital needs your name and date of birth"
          lead={
            data.stopped
              ? `Step 3 of 4. ${waitsForSharing("demo-hospital")}`
              : "Step 3 of 4. They are in your ID wallet. It holds your ID details, not money, and asks you before it sends anything."
          }
        >
          <Panel>
            <PanelBody className="flex flex-col gap-4">
              <Actions yes={openWallet} />
              <Note>The AI agent can’t see them.</Note>
              <Links
                items={[
                  // Once approved, the gateway takes no other way.
                  ...(data.consent && data.consent.status !== "APPROVED"
                    ? [
                        {
                          label: "No digital ID? Go to the hospital desk",
                          onClick: () =>
                            answer.run("yes", async () => {
                              await booking.gateway.chooseDesk(
                                data.consent!.request_id,
                              );
                              await reload();
                            }),
                        },
                      ]
                    : []),
                  soFar(id),
                ]}
              />
              <div className="border-t pt-3">
                <Links
                  items={[
                    {
                      label: "Stop, I don’t want this visit",
                      href: `#/visits/${id}/stop`,
                    },
                  ]}
                />
              </div>
            </PanelBody>
          </Panel>
        </Page>
      );
    case "ticket":
      return <Ticket data={data} />;
    case "confirm":
    case "desk-yes":
      return <Confirm {...props} />;
    case "working":
      return <Working visit={id} />;
    case "booking":
      return (
        <Pending
          title="Booking your visit"
          text="This takes a few seconds."
          note="The hospital’s answer shows here. You also find it under Visits."
        >
          <Links items={[toList]} />
        </Pending>
      );
    case "booked":
      return <Booked data={data} mayCancel={mayCancel} />;
    case "cancelled":
      return (
        <Result
          icon="no"
          title="You cancelled this visit"
          text="Someone else can now take this time."
          note={
            <>
              If someone had a pass for this visit, it has stopped working. The
              hospital keeps the details you already sent.
            </>
          }
          actions={myVisits}
          links={[soFar(id)]}
        />
      );
    case "unsure":
      return (
        <Result
          icon="warn"
          title="We don’t know yet if your visit is booked"
          text="The hospital has not answered. Please don’t book again yet, or you may get two visits."
          note={`Last checked at ${clock(session.now())}. If it stays like this, ask at the hospital desk, open ${deskHours}.`}
          actions={{ yes: { label: "Check again", onClick: reload } }}
        />
      );
    case "expired":
      if (answer.sending) return <Working />;
      return (
        <Result
          icon="no"
          title="Time ran out"
          text="Nothing was booked."
          note={
            data.visit
              ? "The hospital keeps the details you already sent."
              : undefined
          }
          actions={
            data.another
              ? myVisits
              : {
                  yes: {
                    label: "Ask for a new visit",
                    onClick: () => void bookVisit(answer),
                  },
                }
          }
        />
      );
    case "stopped":
      return (
        <Result
          icon="no"
          title="You stopped. Nothing was booked."
          text="The AI agent has no permission from you any more."
          note={
            data.visit ? "The hospital keeps what you already sent." : undefined
          }
          actions={myVisits}
        />
      );
    case "desk-no":
      return (
        <Result
          icon="no"
          title="The desk could not accept your ID"
          text="Nothing was booked."
          note="Ask the person at the desk what is missing. You can ask for a new visit at any time."
          actions={myVisits}
        />
      );
    case "failed":
      return (
        <Result
          icon="no"
          title="Your visit is not booked"
          text="The hospital could not accept your digital ID."
          note="Nothing was booked. You can ask for a new visit, and choose the hospital desk instead."
          actions={myVisits}
        />
      );
  }
}

/** Starts a booking and goes to its visit. */
export const bookVisit = (answer: Answering) =>
  answer.run("yes", async () => {
    go(`#/visits/${await booking.book()}`);
  });

// A wait that goes on says so, and gives the way back.
export function Pending(props: React.ComponentProps<typeof Waiting>) {
  useTitle(props.title);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 20_000);
    return () => clearTimeout(timer);
  }, []);
  return late ? <Slow answered /> : <Waiting {...props} />;
}

const toList = { label: "Go to my visits", href: "#/visits" };

export function Working({
  what = "your visit",
  visit,
}: {
  what?: string;
  /** Her own visit, which she can leave or stop while the agent works. */
  visit?: string;
}) {
  return (
    <Pending
      title="The AI agent is getting things ready"
      text={`It asks the hospital what they need for ${what}.`}
      note="You don’t need to do anything. The next question comes to this page."
    >
      {visit && (
        <>
          <Links items={[toList]} />
          <div className="border-t pt-3">
            <Links
              items={[
                {
                  label: "Stop, I don’t want this visit",
                  href: `#/visits/${visit}/stop`,
                },
              ]}
            />
          </div>
        </>
      )}
    </Pending>
  );
}

function Permission({ data, answer, reload }: Props) {
  const id = data.workflow.workflow_id;
  return (
    <Question
      title="May the AI agent book one visit for you?"
      lead={`Step 1 of 4. You have until ${when(data.grant.expires_at, session.now())}, and you can always ask again.`}
      top={
        <Gets
          title="The AI agent can"
          notTitle="The AI agent can’t"
          not="See your name, your ID or the reason for your visit."
        >
          <p className="mt-1">Book one visit at Demo Hospital, one time.</p>
        </Gets>
      }
      no={{
        label: "No, don’t allow",
        onClick: () =>
          answer.run("no", async () => {
            await booking.stopVisit(id);
            await reload();
          }),
      }}
      yes={{
        label: "Yes, allow one visit",
        onClick: () =>
          answer.run("yes", async () => {
            await booking.allow(data.grant.grant_id, id, BOOK);
            await reload();
          }),
      }}
      sending={answer.sending}
      note="Nothing is booked yet. We ask you again before the visit is booked."
      links={[soFar(id)]}
    />
  );
}

type FormOptions = Awaited<ReturnType<typeof booking.form>>;

/** The reason is undefined when not asked for, null when it cannot be read. */
export async function loadForm(id: string, withReason: boolean) {
  const [options, reason] = await Promise.all([
    booking.form(id),
    withReason ? booking.reason(id).catch(() => null) : undefined,
  ]);
  return { options, reason };
}

// `loaded` lets a test render the form: effects do not run there.
export function Form({
  data,
  answer,
  reload,
  change,
  loaded,
}: Props & {
  /** Opened from the last question, with everything that was sent. */
  change?: boolean;
  loaded?: { options: FormOptions; reason?: string | null };
}) {
  const id = data.workflow.workflow_id;
  const narrow = useNarrow();
  const title = "What is the visit for?";
  useTitle(title);
  // Set when the hospital refused the time that was sent before.
  const lost = data.visit?.status === "NOT_BOOKED" ? data.visit : undefined;
  const [options, setOptions] = useState(loaded?.options);
  // The reason she sent with the refused time, so that it is not lost.
  const [earlier, setEarlier] = useState(loaded?.reason);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const [taken, setTaken] = useState(lost?.slot);
  const before = change ? data.visit : lost;
  const [choice, setChoice] = useState({
    department: before?.department ?? "",
    slot: change ? (data.visit?.slot ?? "") : "",
    reason: loaded?.reason ?? "",
  });
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let gone = false;
    setFailed(false);
    // Read once, before the form first shows: never over what she typed.
    loadForm(id, Boolean(before) && earlier === undefined).then(
      ({ options: found, reason }) => {
        if (gone) return;
        setOptions(found);
        if (reason !== undefined) setEarlier(reason);
        setChoice((old) => ({
          ...old,
          department: old.department,
          reason: old.reason || reason || "",
          slot: found.slots.includes(old.slot) ? old.slot : "",
        }));
      },
      () => gone || setFailed(true),
    );
    return () => {
      gone = true;
    };
  }, [id, round]);

  if (failed)
    return (
      <Result
        icon="warn"
        title="We can’t load the free times"
        text="Check your internet connection, then try again."
        note="Nothing was sent."
        actions={{
          yes: { label: "Try again", onClick: () => setRound(round + 1) },
        }}
      />
    );
  if (!options)
    return <LoadingPage title={title} what="Loading the question for you." />;

  const send = (event: React.FormEvent) => {
    event.preventDefault();
    if (!choice.department || !choice.slot) return setMissing(true);
    void answer.run("yes", async () => {
      try {
        await booking.hospital.send(options.token, {
          department: choice.department,
          slot: choice.slot,
          ...(choice.reason.trim() ? { reason: choice.reason.trim() } : {}),
        });
      } catch (error) {
        if (codeOf(error) !== "SLOT_UNAVAILABLE") throw error;
        setTaken(choice.slot);
        setRound((n) => n + 1);
        return;
      }
      await reload();
      if (change) go(`#/visits/${id}`);
    });
  };
  const gone =
    taken && Date.parse(taken) <= session.now()
      ? "has passed"
      : "was just taken";
  const error = taken
    ? `${slotLong(taken)} ${gone}. Choose another time.`
    : missing && !choice.slot
      ? "Choose a time."
      : undefined;

  return (
    <Page
      title={title}
      lead="Step 2 of 4. Only the hospital sees your answer. The AI agent can’t."
      back={
        change
          ? { href: `#/visits/${id}`, label: "Back to the question" }
          : undefined
      }
    >
      <Panel>
        <form onSubmit={send} noValidate>
          <PanelBody className="flex flex-col gap-5">
            <p className="flex gap-3 border-b pb-5">
              <CircleAlert
                aria-hidden="true"
                className="mt-0.5 size-5 shrink-0"
              />
              <span>
                <strong className="font-medium">Is it an emergency?</strong>{" "}
                Don’t wait for a visit. Call 112 now.
              </span>
            </p>
            <Split className="gap-x-3 gap-y-5 min-[760px]:grid-cols-[minmax(0,.75fr)_minmax(0,1fr)]">
              <Field
                label="Department"
                error={
                  missing && !choice.department
                    ? "Choose a department."
                    : undefined
                }
              >
                {(control) => (
                  <Select
                    {...control}
                    value={choice.department}
                    onChange={(e) =>
                      setChoice({ ...choice, department: e.target.value })
                    }
                  >
                    <option value="">Choose a department</option>
                    {options.departments.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="Day and time" error={error}>
                {(control) => (
                  <Select
                    {...control}
                    value={choice.slot}
                    onChange={(e) => {
                      setTaken(undefined);
                      setChoice({ ...choice, slot: e.target.value });
                    }}
                  >
                    <option value="">Choose a time</option>
                    {options.slots.map((slot) => (
                      <option key={slot} value={slot}>
                        {(narrow ? slotShort : slotLong)(slot)}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </Split>
            <Field
              label={
                <>
                  Why do you need the visit?{" "}
                  <span className="font-normal text-muted-foreground">
                    You can leave this empty.
                  </span>
                </>
              }
            >
              {(control) => (
                <textarea
                  {...control}
                  rows={2}
                  maxLength={256}
                  value={choice.reason}
                  onChange={(e) =>
                    setChoice({ ...choice, reason: e.target.value })
                  }
                  className="min-h-12 w-full rounded-md border border-input bg-card p-3 text-body"
                />
              )}
            </Field>
            {earlier === null && (
              <Note>Your earlier reason could not be loaded.</Note>
            )}
            <Actions
              sending={answer.sending}
              yes={{ label: "Send to the hospital", type: "submit" }}
            />
            <Links items={[soFar(id)]} />
            <div className="border-t pt-3">
              <Links
                items={[
                  {
                    label: "Stop, I don’t want this visit",
                    href: `#/visits/${id}/stop`,
                  },
                ]}
              />
            </div>
          </PanelBody>
        </form>
      </Panel>
    </Page>
  );
}

function Confirm({ data, answer, reload }: Props) {
  const id = data.workflow.workflow_id;
  const desk = data.screen === "desk-yes";
  const title = desk
    ? "The desk checked your ID. Book this visit?"
    : "Book this visit?";
  useTitle(title);
  const until = when(answerBy(data), session.now());
  const items = [
    {
      label: "Department",
      value: data.visit?.name ?? "",
    },
    ...facts(data),
    ...(desk
      ? [{ label: "Your ticket", value: data.workflow.desk_ticket }]
      : []),
  ];
  return (
    <Page title={title} lead={`Step 4 of 4. You have until ${until}.`}>
      <Panel>
        <Facts items={items} />
        <PanelBody className="flex flex-col gap-4 border-t">
          <Actions
            sending={answer.sending}
            no={{
              label: "No, don’t book",
              onClick: () =>
                answer.run("no", async () => {
                  await booking.stopVisit(id);
                  await reload();
                }),
            }}
            yes={{
              label: "Yes, book it",
              onClick: () =>
                answer.run("yes", async () => {
                  bookedHere.add(id);
                  // A lost answer is settled by what the server says next.
                  await booking.gateway.approveOperation(data.op.operation_ref);
                  await reload();
                }),
            }}
          />
          <Note>If you say no, nothing is booked.</Note>
          <Links
            items={[
              {
                label: "Change the day or time",
                href: `#/visits/${id}/change`,
              },
              ...(desk ? [] : [soFar(id)]),
            ]}
          />
        </PanelBody>
      </Panel>
    </Page>
  );
}

// Where to go, on the confirmation and on the visit's page.
const contact = [
  {
    label: "Where",
    value: <MadeUp what="address">{HOSPITAL_ADDRESS}</MadeUp>,
  },
  {
    label: "Phone",
    value: <MadeUp what="number">{HOSPITAL_PHONE}</MadeUp>,
  },
];

function Booked({ data, mayCancel }: { data: Owner; mayCancel: boolean }) {
  const id = data.workflow.workflow_id;
  const visit = data.visit;
  const name = visit ? shortDepartment(visit.name) : "Hospital visit";
  const ticket = data.workflow.desk_ticket;
  const along = companion(data.workflow);
  const mayAdd = canInvite(data.workflow, session.now());
  const justBooked = bookedHere.has(id) && !ticket && along === "none";
  const add = {
    label: "Add someone coming with me",
    href: `#/visits/${id}/add`,
  };
  useTitle(justBooked ? "Your visit is booked" : name);
  const calendar = visit && {
    label: "Add to calendar",
    icon: CalendarPlus,
    onClick: () => saveCalendarFile(visit.slot),
  };
  const cancelling = mayCancel
    ? [{ label: "Cancel this visit", href: `#/visits/${id}/cancel` }]
    : [];
  if (justBooked && visit)
    return (
      <Result
        icon="ok"
        title="Your visit is booked"
        text={`${name} at Demo Hospital, ${day(visit.slot)} at ${time(visit.slot)}.`}
        facts={contact}
        note={
          <>
            {arrive} {mayCancel && change}
            <span className="mt-2 block">
              The AI agent can’t book again without asking you.
            </span>
          </>
        }
        actions={{ no: mayAdd ? add : undefined, ...myVisits }}
        // This tab keeps showing this screen, so both are here too.
        links={[
          soFar(id),
          ...(calendar
            ? [{ label: calendar.label, onClick: calendar.onClick }]
            : []),
          ...cancelling,
        ]}
      />
    );
  return (
    <Page
      title={name}
      lead={
        ticket
          ? "Your visit is booked. Show your ticket when you arrive."
          : "Your visit is booked."
      }
      back={toVisits}
    >
      <Panel>
        <Facts
          items={[
            ...(ticket ? [{ label: "Your ticket", value: ticket }] : []),
            ...(visit
              ? [
                  { label: "Day", value: day(visit.slot) },
                  { label: "Time", value: time(visit.slot) },
                ]
              : []),
            ...contact,
          ]}
        />
        <PanelBody className="flex flex-col gap-4 border-t">
          {along === "none" ? (
            (calendar || mayAdd) && (
              <Actions
                no={calendar || add}
                yes={calendar && mayAdd ? { ...add, outline: true } : undefined}
              />
            )
          ) : (
            <>
              {calendar && <Actions no={calendar} />}
              <Companion data={data} inline />
            </>
          )}
          <Note>
            {ticket
              ? "The hospital did not store your name, so it finds you by this ticket."
              : arrive}{" "}
            {mayCancel && change}
          </Note>
          <Links items={[soFar(id), ...cancelling]} />
        </PanelBody>
      </Panel>
    </Page>
  );
}

function MadeUp({ what, children }: { what: string; children: string }) {
  return (
    <>
      {children}
      <span className="block font-normal text-muted-foreground">
        Made-up {what}
      </span>
    </>
  );
}

function Cancel({
  data,
  answer,
  yes,
}: {
  data: Owner;
  answer: Answering;
  yes: () => void;
}) {
  const id = data.workflow.workflow_id;
  const visit = data.visit!;
  return (
    <Question
      title="Cancel this visit?"
      lead={`${shortDepartment(visit.name)}, ${slotLong(visit.slot)}.`}
      no={{ label: "No, keep it", href: `#/visits/${id}` }}
      yes={{ label: "Yes, cancel the visit", onClick: yes }}
      sending={answer.sending}
      note="Someone else can then take this time. If someone has a pass for this visit, it stops working. The hospital keeps the details you already sent."
    />
  );
}

function Unfinished({
  again,
  failed,
  sending,
}: {
  again: () => void;
  failed: boolean;
  sending?: "no" | "yes";
}) {
  return (
    <Result
      icon="warn"
      title="We could not finish cancelling"
      text="The time is free again, but a pass for this visit may still work."
      note={
        failed
          ? "It did not work just now. Try again in a little while."
          : undefined
      }
      actions={{ yes: { label: "Try again", onClick: again }, sending }}
      links={[{ label: "Go to my visits", href: "#/visits" }]}
    />
  );
}

function Ticket({ data }: { data: Owner }) {
  // Choosing the desk moved the permission's end: that is the deadline.
  const until = data.grant?.expires_at ?? data.workflow.expires_at;
  const title = `Go to the hospital desk before ${withDay(until, session.now())}`;
  useTitle(title);
  const code = data.workflow.desk_ticket!;
  const visit = data.visit;
  return (
    <Page
      title={title}
      lead="Show this ticket there. Your visit is not booked yet."
      back={toVisits}
    >
      <Panel>
        <p
          aria-label={`Ticket ${[...code].join(" ")}`}
          className="border-b py-6 text-center text-code font-medium tracking-widest"
        >
          {code}
        </p>
        <Facts
          items={[
            { label: "Desk open", value: deskHours },
            { label: "Bring", value: "A photo ID" },
            ...(visit
              ? [
                  {
                    label: "Time you asked for",
                    value: slotLong(visit.slot),
                  },
                ]
              : []),
          ]}
        />
        <div className={boxed + " border-t"}>
          <p>
            After the desk checks your ID, this page asks you to say yes to the
            booking.
          </p>
          <Note>If you are late, ask for a new visit.</Note>
          {session.practice() && (
            <Actions
              no={{ label: "Open the practice desk", href: "#/desk/practice" }}
            />
          )}
          <div className="border-t pt-3">
            <Links
              items={[
                {
                  label: "Stop, I don’t want this visit",
                  href: `#/visits/${data.workflow.workflow_id}/stop`,
                },
              ]}
            />
          </div>
        </div>
      </Panel>
    </Page>
  );
}

function Stop({ data, answer, reload }: Props) {
  const id = data.workflow.workflow_id;
  return (
    <Question
      title="Stop this visit?"
      lead="Nothing will be booked."
      back={{ href: `#/visits/${id}`, label: "Back to the question" }}
      no={{ label: "Go back", href: `#/visits/${id}` }}
      yes={{
        label: "Yes, stop it",
        onClick: () =>
          answer.run("yes", async () => {
            await booking.stopVisit(id);
            // First the new state: the old one would open the question again.
            await reload();
            go(`#/visits/${id}`);
          }),
      }}
      sending={answer.sending}
      note="The hospital keeps what you already sent. You can ask for a new visit at any time."
    />
  );
}

/** What the agent is doing once the booking is on its way. */
export const sentNow = (screen: string) =>
  screen === "unsure"
    ? "We don’t know yet if it has booked."
    : "It is booking one visit.";

const mayTakeBack = (data: Owner) =>
  data.grant?.status === "ACTIVE" &&
  !ended(data.screen) &&
  !atService(data.screen);

function TakeBack({ data, answer, reload }: Props) {
  const id = data.workflow.workflow_id;
  const back = `#/visits/${id}/agent`;
  return (
    <Question
      title="Take the permission back?"
      lead="The AI agent can’t book this visit after that."
      no={{ label: "Go back", href: back }}
      yes={{
        label: "Yes, take it back",
        onClick: () =>
          answer.run("yes", async () => {
            // Also ends the agent's run, which would block a new visit.
            await booking.stopVisit(id);
            await reload();
            // Ends on the screen that says nothing was booked.
            go(`#/visits/${id}`);
          }),
      }}
      sending={answer.sending}
      note={`Nothing is booked yet.${data.visit ? " The hospital keeps the details you already sent." : ""} You can ask for a new visit at any time.`}
    />
  );
}

function StopLink({ data, answer, reload }: Props) {
  const id = data.workflow.workflow_id;
  return (
    <Question
      title="Stop this link?"
      lead="Nobody can use the link after that."
      no={{ label: "Go back", href: `#/visits/${id}` }}
      yes={{
        label: "Yes, stop the link",
        onClick: () =>
          answer.run("yes", async () => {
            const found = (await booking.gateway.invitations()).find(
              (item) =>
                item.workflow_id === id &&
                item.role === "INVITER" &&
                item.status === "APPROVED",
            );
            if (found)
              await booking.gateway.stopInvitation(found.invitation_id);
            await reload();
            go(`#/visits/${id}`);
          }),
      }}
      sending={answer.sending}
      note="Your visit stays booked."
    />
  );
}

function Agent({ data }: Props) {
  const id = data.workflow.workflow_id;
  const title = "What can the AI agent do?";
  useTitle(title);
  const grant = data.grant;
  const active = grant?.status === "ACTIVE" && !ended(data.screen);
  return (
    <Page
      title={title}
      lead={
        atService(data.screen)
          ? sentNow(data.screen)
          : active
            ? `It can book one visit at Demo Hospital, until ${when(grant.expires_at, session.now())}.`
            : "Nothing. It has no permission from you."
      }
      back={toVisits}
    >
      {/* Sent already: taking it back would stop nothing. */}
      {active && !atService(data.screen) && (
        <Panel>
          <PanelBody className="flex flex-col gap-4">
            <p>It has not booked anything yet.</p>
            <Note>
              If you take this back, it can’t book. The hospital keeps the
              details you already sent.
            </Note>
            <Actions
              no={{
                label: "Take it back",
                href: `#/visits/${id}/take-back`,
              }}
            />
          </PanelBody>
        </Panel>
      )}
    </Page>
  );
}
