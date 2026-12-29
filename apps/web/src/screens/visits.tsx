import { CalendarDays, CircleX } from "lucide-react";

import { booking, session } from "@/api/browser";
import { AgentMark } from "@/components/agent-mark";
import { Actions } from "@/components/app/actions";
import { ChoiceList, ChoiceRow } from "@/components/app/choice-list";
import { Page, Panel, PanelBody } from "@/components/app/page";
import type { HomeData } from "@/booking/app";
import { answerBy, asks } from "@/booking/state";
import { shortDepartment, slotLong, when } from "@/booking/words";
import type { Route } from "@/route";

import { GuestVisit } from "./guest";
import { Failed, Loaded } from "./parts";
import { go, useAnswer, useLoad, useTitle } from "./use";
import { OwnerVisit, Working } from "./visit";

type Item = HomeData["visits"][number];

export default function Visits({
  route,
}: {
  route: Extract<Route, { page: "visits" }>;
}) {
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

function Home() {
  const load = useLoad(() => booking.home(), "home", 10_000);
  return (
    <Loaded load={load} title="Your visits" what="Loading your visits." rows={3}>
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
          : item.screen === "said-no"
            ? "You said no. You have no pass."
            : "Open it to see the next step.",
    };
  const visit = item.visit;
  const name = visit ? shortDepartment(visit.name) : "Hospital visit";
  if (asks(item.screen)) {
    const consent = waiting.find(
      (c) => c.workflow_id === item.workflow.workflow_id,
    );
    const by = consent?.expires_at ?? answerBy(item);
    return { name, answer: `Answer by ${when(by, session.now())}.` };
  }
  const answer = {
    booked: visit ? `${slotLong(visit.slot)}. Booked.` : "Booked.",
    stopped: "You stopped this visit.",
    expired: "Time ran out. Nothing was booked.",
    failed: "Nothing was booked.",
    "desk-no": "The desk could not accept your ID. Nothing was booked.",
    ticket: "Show your ticket at the hospital desk.",
    unsure: "We don’t know yet if it is booked.",
    booking: "Booking your visit.",
    working: "The AI agent is getting things ready.",
  }[item.screen as string];
  return { name, answer: answer ?? "" };
}

function List({ data }: { data: HomeData }) {
  const answer = useAnswer();
  const { visits, waiting, active } = data;
  const needs = visits.filter((item) => item.owner && asks(item.screen));
  const title = "Your visits";
  useTitle(title);

  if (answer.failed) return <Failed answer={answer} />;
  // The agent makes the visit; this takes a few seconds.
  if (answer.sending) return <Working />;

  const book = {
    label: "Book a hospital visit",
    onClick: () =>
      answer.run("yes", async () => {
        go(`#/visits/${await booking.book()}`);
      }),
  };

  if (!visits.length)
    return (
      <Page title={title} lead="You have no visits yet.">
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

  const sorted = [
    ...needs,
    ...visits.filter((item) => !needs.includes(item)),
  ];
  const agentVisit =
    active?.workflow_id ?? visits.find((i) => i.owner)?.workflow.workflow_id;
  return (
    <Page
      title={title}
      lead={
        needs.length === 0
          ? "Nothing needs your answer right now."
          : needs.length === 1
            ? "One visit needs your answer."
            : `${needs.length} visits need your answer.`
      }
    >
      {needs.length === 0 && <Actions yes={book} />}
      <ChoiceList>
        {sorted.map((item) => (
          <ChoiceRow
            key={item.workflow.workflow_id}
            icon={
              needs.includes(item)
                ? AgentMark
                : item.owner && item.screen === "stopped"
                  ? CircleX
                  : CalendarDays
            }
            {...rowOf(item, waiting)}
            href={`#/visits/${item.workflow.workflow_id}`}
          />
        ))}
      </ChoiceList>
      {agentVisit && (
        <ChoiceList>
          <ChoiceRow
            icon={AgentMark}
            name="What can the AI agent do?"
            answer={
              active
                ? `It can book one visit, until ${when(active.expires_at, session.now())}.`
                : "Nothing. It has no permission from you."
            }
            href={`#/visits/${agentVisit}/agent`}
          />
        </ChoiceList>
      )}
    </Page>
  );
}
