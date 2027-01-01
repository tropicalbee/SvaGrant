// The invited person's pass, one question at a time, from the server's state.

import { booking, session } from "@/api/browser";
import { PASS } from "@/api/gateway";
import { names } from "@/api/session";
import { Actions } from "@/components/app/actions";
import { Facts, Page, Panel, PanelBody } from "@/components/app/page";
import type { VisitData } from "@/booking/app";
import { answerBy } from "@/booking/state";
import { clock, day, deskHours, when } from "@/booking/words";

import {
  AskAgain,
  Failed,
  Gets,
  Note,
  Question,
  Result,
  SharingStopped,
  waitsForSharing,
} from "./parts";
import { Share } from "./share";
import { useAnswer, useTitle } from "./use";
import { Pending, Working } from "./visit";

type Invited = Extract<VisitData, { owner: false }>;

// Said no at the last question: the pass desk had already checked.
const declinedLast = new Set<string>();
const myVisits = { yes: { label: "Go to my visits", href: "#/visits" } };

export function GuestVisit({
  data,
  reload,
}: {
  data: Invited;
  reload: () => void | Promise<void>;
}) {
  const answer = useAnswer();
  const id = data.workflow.workflow_id;
  const { screen, grant, op } = data;

  if (answer.waiting)
    return <AskAgain answer={answer} name={names[session.who() ?? "tara"]} />;
  if (answer.failed) return <Failed answer={answer} />;

  const decline = () =>
    answer.run("no", async () => {
      if (screen === "confirm") declinedLast.add(op.operation_ref);
      await booking.gateway.declineOperation(op.operation_ref);
      await reload();
    });

  if (screen === "share" && data.stopped)
    return <SharingStopped text={waitsForSharing("demo-attendant")} />;

  switch (screen) {
    case "permission":
      return (
        <Question
          title="May the AI agent get one pass for you?"
          lead={`For Demo Hospital. You have until ${when(grant.expires_at, session.now())}.`}
          top={
            <Gets
              title="The AI agent can"
              notTitle="The AI agent can’t"
              not="See your name, your age or your ID."
            >
              <p className="mt-1">Get one pass, one time.</p>
            </Gets>
          }
          no={{ label: "No, don’t allow", onClick: decline }}
          yes={{
            label: "Yes, allow one pass",
            onClick: () =>
              answer.run("yes", async () => {
                await booking.allow(grant.grant_id, id, PASS);
                await reload();
              }),
          }}
          sending={answer.sending}
          note="No pass is made yet. We ask you again before that."
        />
      );
    case "share":
      return data.consent ? (
        <Share
          consent={data.consent}
          onShared={reload}
          onRefused={async () => {
            await booking.refuse(data.consent!);
            await reload();
          }}
        />
      ) : (
        <Working what="your pass" />
      );
    case "confirm":
      return (
        <Confirm data={data} answer={answer} no={decline} reload={reload} />
      );
    case "working":
      return <Working what="your pass" />;
    case "booking":
      return (
        <Pending
          title="Getting your pass"
          text="This takes a few seconds."
          note="The pass desk’s answer shows here. You also find it under Visits."
        />
      );
    case "pass":
      return <Pass code={data.passCode} booked={data.passAt} />;
    case "unsure":
      return (
        <Result
          icon="warn"
          title="We don’t know yet if you have your pass"
          text="The pass desk has not answered."
          note={`Last checked at ${clock(session.now())}. If it stays like this, ask at the hospital desk, open ${deskHours}.`}
          actions={{ yes: { label: "Check again", onClick: reload } }}
        />
      );
    case "said-no":
      // Past the check, the pass desk has had their name and age.
      return declinedLast.has(op.operation_ref) ||
        op.state === "READY_FOR_EXECUTION" ? (
        <Result
          icon="no"
          title="You said no"
          text="No pass was made."
          note="The pass desk checked your name and age, and did not keep them. Their visit is still booked."
          actions={myVisits}
        />
      ) : (
        <SaidNo />
      );
    case "not-accepted":
      return (
        <Result
          icon="no"
          title="You did not get a pass"
          text="The pass desk could not accept your digital ID."
          note="The pass needs a digital ID that shows you are 18 or older. At the hospital, ask the desk if you may go in with them."
          actions={myVisits}
        />
      );
    case "pass-ended":
      // Not why: what the owner did with the visit is the owner's (story.md 25.14).
      return (
        <Result
          icon="no"
          title="Your pass has ended"
          text="It does not let you in any more."
          note="Ask the person you were going with."
          actions={myVisits}
        />
      );
    case "no-pass":
      return (
        <Result
          icon="no"
          title="There is no pass to get any more"
          text="No pass was made."
          note="Ask the person you were going with."
          actions={myVisits}
        />
      );
    case "link-ended":
      // The link was used, and the gateway takes no second one.
      return (
        <Result
          icon="no"
          title="Time ran out"
          text="No pass was made."
          note="At the hospital, ask the desk if you may go in with them."
          actions={myVisits}
        />
      );
  }
}

export function SaidNo({
  untold,
  signedIn = true,
}: {
  /** Said on the link itself, which nobody else hears of. */
  untold?: boolean;
  signedIn?: boolean;
}) {
  return (
    <Result
      icon="no"
      title="You said no"
      // Only on the link itself is it known that nothing was sent.
      text={
        untold
          ? "You have no pass. Nothing of yours was sent."
          : "You have no pass."
      }
      note={
        <>
          {untold
            ? "They are not told. Please tell them yourself."
            : "Their visit is still booked. They can send you a new link if you change your mind."}
          {!signedIn && (
            <span className="mt-2 block">You can close this page.</span>
          )}
        </>
      }
      actions={signedIn ? myVisits : undefined}
    />
  );
}

export function LinkEnded() {
  return (
    <Result
      icon="no"
      title="We can’t open this link"
      text="It may have run out or been used already."
      note="Open it again from your message. If it still does not open, tell the person who sent it."
      actions={myVisits}
    />
  );
}

function Confirm({
  data,
  answer,
  no,
  reload,
}: {
  data: Invited;
  answer: ReturnType<typeof useAnswer>;
  no: () => void;
  reload: () => void | Promise<void>;
}) {
  const title = "Get this pass?";
  useTitle(title);
  return (
    <Page
      title={title}
      lead={`You have until ${when(answerBy(data), session.now())}.`}
    >
      <Panel>
        <Facts
          items={[
            { label: "Hospital", value: "Demo Hospital" },
            { label: "For", value: "Going in with one patient" },
            { label: "Good for", value: "14 days after it is made" },
          ]}
        />
        <PanelBody className="flex flex-col gap-4 border-t">
          <Actions
            sending={answer.sending}
            no={{ label: "No, don’t get it", onClick: no }}
            yes={{
              label: "Yes, get my pass",
              onClick: () =>
                answer.run("yes", async () => {
                  await booking.gateway.approveOperation(data.op.operation_ref);
                  await reload();
                }),
            }}
          />
          <Note>If you say no, no pass is made.</Note>
        </PanelBody>
      </Panel>
    </Page>
  );
}

// The server's limit (services/attendant, passLifeMs).
const PASS_LIFE_MS = 14 * 86_400_000;

function Pass({ code, booked }: { code?: string | null; booked?: string }) {
  const title = "You have your pass";
  useTitle(title);
  return (
    <Page title={title} lead="Show this code at the hospital.">
      <Panel>
        {code && (
          <p
            aria-label={`Pass ${[...code].join(" ")}`}
            className="border-b py-6 text-center text-code font-medium tracking-widest"
          >
            {code}
          </p>
        )}
        <Facts
          items={[
            { label: "Hospital", value: "Demo Hospital" },
            { label: "For", value: "Going in with one patient" },
            { label: "Day and time", value: "Ask the person you go with" },
          ]}
        />
        <PanelBody className="flex flex-col gap-4 border-t">
          <p>
            {booked
              ? `It works until ${day(new Date(Date.parse(booked) + PASS_LIFE_MS).toISOString())}.`
              : "It works for 14 days after it was made."}
          </p>
          <p>
            We can’t show you the day and time, because their visit is private.
          </p>
          <Note>
            The pass desk checked your name and age, and did not keep them. You
            find this pass again under Visits.
          </Note>
        </PanelBody>
      </Panel>
    </Page>
  );
}
