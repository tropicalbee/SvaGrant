import { useState } from "react";
import { CalendarDays, CircleAlert, CircleX, IdCard } from "lucide-react";

import { booking, session } from "@/api/browser";
import { usePerson } from "@/api/person";
import { AgentMark } from "@/components/agent-mark";
import { Actions } from "@/components/app/actions";
import { ChoiceList, ChoiceRow } from "@/components/app/choice-list";
import { Page, Panel, PanelBody } from "@/components/app/page";
import type { HomeData } from "@/booking/app";
import { answerBy, asks, atService } from "@/booking/state";
import {
  day,
  deskHours,
  shortDepartment,
  slotLong,
  when,
} from "@/booking/words";
import type { Route } from "@/route";
import { scripted } from "@/scripted/on";

import { GuestVisit } from "./guest";
import { OpenWallet } from "./open";
import { Failed, Loaded, Note } from "./parts";
import { useAnswer, useLoad, useTitle } from "./use";
import { bookVisit, OwnerVisit, sentNow, Working } from "./visit";

type Item = HomeData["visits"][number];

export default function Visits({
  route,
}: {
  route: Extract<Route, { page: "visits" }>;
}) {
  const [, setOpened] = useState(0);
  // Signed out, for example in the ID wallet: ask here, and stay here.
  if (session.practice() && !session.who())
    return (
      <OpenWallet
        title="Sign in to see your visits"
        button="Sign in"
        done={() => setOpened((n) => n + 1)}
      />
    );
  return route.id ? (
    <One key={route.id} id={route.id} part={route.part} />
  ) : (
    <Home />
  );
}

function One({
  id,
  part,
}: {
  id: string;
  part?: Extract<Route, { page: "visits" }>["part"];
}) {
  const load = useLoad(() => booking.visit(id), `visit-${id}`);
  return (
    <Loaded load={load} title="One moment" what="Loading your visit.">
      {(data) =>
        data.owner ? (
          <OwnerVisit data={data} part={part} reload={load.reload} />
        ) : (
          <GuestVisit data={data} reload={load.reload} />
        )
      }
    </Loaded>
  );
}

const hello = (name?: string) => (name ? `Hello, ${name}` : "Your visits");

function Home() {
  const person = usePerson();
  const load = useLoad(() => booking.home(), "home", 10_000);
  return (
    <Loaded
      load={load}
      title={hello(person?.name)}
      what="Loading your visits."
      rows={3}
      wide
      here
    >
      {(data) => <List data={data} />}
    </Loaded>
  );
}

export function rowOf(item: Item, waiting: HomeData["waiting"]) {
  if (!item.owner)
    return {
      name: "Your pass",
      answer:
        item.screen === "pass"
          ? "Going in with one patient."
          : ({
              unsure: "We don’t know yet if you have your pass.",
              "said-no": "You said no. You have no pass.",
              "not-accepted": "You did not get a pass.",
              "link-ended": "Time ran out. You have no pass.",
              "pass-ended": "Your pass has ended.",
              "no-pass": "There is no pass to get any more.",
            }[item.screen as string] ?? "Open it to see the next step."),
    };
  const visit = item.visit;
  const name = visit ? shortDepartment(visit.name) : "Hospital visit";
  if (asks(item.screen)) {
    const consent = waiting.find(
      (c) => c.workflow_id === item.workflow.workflow_id,
    );
    const by = consent?.expires_at ?? answerBy(item);
    return { name, answer: `Needs your answer by ${when(by, session.now())}.` };
  }
  // Ended visits have no time of their own: the day they were asked tells them apart.
  const asked = (how: string) =>
    `Asked ${day(item.workflow.created_at)}. ${how}`;
  const answer = {
    booked: visit ? `${slotLong(visit.slot)}. Booked.` : "Booked.",
    stopped: asked("You stopped it."),
    expired: asked("Time ran out."),
    failed: asked("Your digital ID was not accepted."),
    "desk-no": asked("The desk could not accept your ID."),
    ticket: "Show your ticket at the hospital desk.",
    unsure: "We don’t know yet if it is booked.",
    cancelled: "You cancelled this visit.",
    "cancel-unfinished": "Cancelling is not finished.",
    booking: "Booking your visit.",
    working: "The AI agent is getting things ready.",
  }[item.screen as string];
  return { name, answer: answer ?? "" };
}

export function List({ data }: { data: HomeData }) {
  const answer = useAnswer();
  const { visits, waiting, active } = data;
  const needs = visits.filter((item) => item.owner && asks(item.screen));
  const unsure = visits.filter((i) => i.owner && i.screen === "unsure");
  const unfinished = visits.filter(
    (i) => i.owner && i.screen === "cancel-unfinished",
  );
  const busy = visits.some(
    (i) => i.owner && (i.screen === "booking" || i.screen === "working"),
  );
  const title = hello(usePerson()?.name);
  useTitle("Home");

  if (answer.failed) return <Failed answer={answer} />;
  // The agent makes the visit; this takes a few seconds.
  if (answer.sending) return <Working />;

  // The soonest booked visit that is still to come.
  const next = visits
    .flatMap((i) =>
      i.owner && i.screen === "booked" && i.visit ? [i.visit.slot] : [],
    )
    .filter((slot) => Date.parse(slot) > session.now())
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const sent = visits.find(
    (i) => i.owner && i.workflow.workflow_id === active?.workflow_id,
  );
  const book = {
    label: next ? "Book another visit" : "Book a hospital visit",
    onClick: () => void bookVisit(answer),
  };

  // Practice copies only: the servers give a real account nothing here, and the
  // scripted demo has no servers to refuse anything.
  const stopped = session.practice() && !scripted && (
    <ChoiceRow
      icon={CircleX}
      name="See what gets stopped"
      answer="Four situations to try. Nothing is booked."
      href="#/stopped"
    />
  );

  const wallet = (
    <ChoiceRow
      icon={IdCard}
      name="ID wallet"
      answer="See who has your details."
      href="#/wallet"
    />
  );

  if (!visits.length)
    return (
      <Page
        title={title}
        lead="You have no visits yet."
        wide
        aside={
          <ChoiceList>
            {wallet}
            {stopped}
          </ChoiceList>
        }
      >
        <Panel>
          <PanelBody className="flex flex-col gap-4">
            <p>
              Ask for a hospital visit, and the AI agent books it for you. It
              asks you before each step and never sees your details.
            </p>
            <Actions yes={book} />
          </PanelBody>
        </Panel>
      </Page>
    );

  const first = [...needs, ...unsure, ...unfinished];
  const sorted = [...first, ...visits.filter((item) => !first.includes(item))];
  const unknown = (which: string) =>
    `We don’t know yet if ${which} visit is booked. Please don’t book again.`;
  const agentVisit =
    active?.workflow_id ?? visits.find((i) => i.owner)?.workflow.workflow_id;
  return (
    <Page
      title={title}
      lead={
        needs.length
          ? `${needs.length === 1 ? "One visit needs" : `${needs.length} visits need`} your answer.${unsure.length ? ` ${unknown("another")}` : ""}`
          : unsure.length
            ? unknown("one")
            : unfinished.length
              ? "Cancelling a visit is not finished."
              : busy
                ? "The AI agent is working on a visit."
                : next
                  ? `Your next visit is ${slotLong(next)}.`
                  : "Nothing needs your answer right now."
      }
      wide
      aside={
        <ChoiceList>
          {agentVisit && (
            <ChoiceRow
              icon={AgentMark}
              name="What can the AI agent do?"
              answer={
                sent?.owner && atService(sent.screen)
                  ? sentNow(sent.screen)
                  : active
                    ? `It can book one visit, until ${when(active.expires_at, session.now())}.`
                    : "Nothing. It has no permission from you."
              }
              href={`#/visits/${agentVisit}/agent`}
            />
          )}
          {wallet}
          {stopped}
        </ChoiceList>
      }
    >
      {needs.length > 0 ? (
        <Actions
          yes={{
            label: "Answer now",
            href: `#/visits/${needs[0].workflow.workflow_id}`,
          }}
        />
      ) : unsure.length > 0 ? (
        <div className="flex flex-col gap-3">
          <Actions
            yes={{
              label: "Check that visit",
              href: `#/visits/${unsure[0].workflow.workflow_id}`,
            }}
          />
          <Note>
            Still no answer? Ask at the hospital desk, open {deskHours}.
          </Note>
        </div>
      ) : (
        !busy && <Actions yes={book} />
      )}
      <h2 className="mt-2 text-head font-medium">Your visits</h2>
      <ChoiceList>
        {sorted.map((item) => (
          <ChoiceRow
            key={item.workflow.workflow_id}
            icon={
              needs.includes(item)
                ? AgentMark
                : item.owner &&
                    (item.screen === "stopped" || item.screen === "cancelled")
                  ? CircleX
                  : unfinished.includes(item)
                    ? CircleAlert
                    : CalendarDays
            }
            {...rowOf(item, waiting)}
            href={`#/visits/${item.workflow.workflow_id}`}
          />
        ))}
      </ChoiceList>
    </Page>
  );
}
