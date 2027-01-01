// "See what gets stopped", for a practice copy: the four situations, the
// question before each one, and what the servers answered.
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, CircleX } from "lucide-react";

import { booking, session } from "@/api/browser";
import { names } from "@/api/session";
import { ChoiceList, ChoiceRow } from "@/components/app/choice-list";
import { column, Facts, Page, Panel, PanelBody } from "@/components/app/page";
import { Waiting } from "@/components/app/result-panel";
import { Button } from "@/components/ui/button";
import {
  demonstrate,
  type Kind,
  kinds,
  type Outcome,
} from "@/booking/demonstration";
import { codeOf } from "@/live/http";

import {
  AskAgain,
  Failed,
  Password,
  passwordProblem,
  Question,
  Result,
} from "./parts";
import { go, useAnswer, useTitle } from "./use";

const SHARED = "Name, date of birth";

export const situations: Record<
  Kind,
  {
    name: string;
    answer: string;
    question: string;
    lead: string;
    yes: string;
    /** It shares details, so it asks for the password as every sharing does. */
    password?: boolean;
    title: string;
    said: string;
    facts: [string, string][];
  }
> = {
  "too-much": {
    name: "The AI agent asks for too much",
    answer: "It wants your home address too.",
    question: "Let the AI agent ask for too much?",
    lead: "It will ask for your home address too. Nothing is shared and nothing is booked.",
    yes: "Yes, let it ask",
    title: "The AI agent was stopped",
    said: "It asked for your home address. It got nothing.",
    facts: [
      ["It asked for", "Home address"],
      ["The hospital needs", SHARED],
      ["Who stopped it", "SvaGrant"],
      ["What the AI agent got", "Nothing"],
    ],
  },
  "taken-back": {
    name: "You take the permission back",
    answer: "Then the AI agent tries to go on.",
    question: "Give the permission and take it back?",
    lead: "In your name, this page lets the AI agent book one visit and takes that back at once. Then the AI agent tries to go on. Nothing is shared and nothing is booked.",
    yes: "Yes, do both",
    title: "The AI agent was stopped",
    said: "You took the permission back. It could not go on.",
    facts: [
      ["It tried to", "Ask for your details"],
      ["Your permission", "Taken back"],
      ["Who stopped it", "SvaGrant"],
      ["What the AI agent got", "Nothing"],
    ],
  },
  twice: {
    name: "Your details are sent twice",
    answer: "Someone sends a copy of what you shared.",
    question: "Send your details twice?",
    lead: "In your name, this page lets the AI agent start a visit, shares your name and date of birth with Demo Hospital, and sends the same copy again. Nothing is booked.",
    yes: "Yes, send it twice",
    password: true,
    title: "The copy was refused",
    said: "Demo Hospital took your details once. It refused the copy.",
    facts: [
      ["What was shared", SHARED],
      ["Sent", "Twice"],
      ["Who stopped it", "Demo Hospital"],
      ["What the copy got", "Nothing"],
    ],
  },
  "run-out": {
    name: "Your digital ID has run out",
    answer: "It is sent to the hospital all the same.",
    question: "Send a digital ID that has run out?",
    lead: "In your name, this page lets the AI agent start a visit and sends Demo Hospital your name and date of birth from a digital ID that has run out. Nothing is booked.",
    yes: "Yes, send it",
    password: true,
    title: "Your digital ID was refused",
    said: "It had run out. Demo Hospital did not accept it.",
    facts: [
      ["What was sent", SHARED],
      ["Your digital ID", "Run out"],
      ["Who stopped it", "Demo Hospital"],
      ["What was booked", "Nothing"],
    ],
  },
};

const toVisits = { href: "#/visits", label: "Back to your visits" };
const another = { label: "Try another one", href: "#/stopped" };

export default function Stopped({ kind }: { kind?: Kind }) {
  if (!session.practice())
    return (
      <Result
        icon="no"
        title="This is only in a practice copy"
        text="A real account has nothing to try here."
        actions={{ yes: { label: "Go to my visits", href: "#/visits" } }}
      />
    );
  if (!session.who()) {
    go("#/wallet");
    return null;
  }
  return kind ? <Situation key={kind} kind={kind} /> : <Pick />;
}

export function Pick() {
  const title = "See what gets stopped";
  useTitle(title);
  return (
    <Page
      title={title}
      lead="Pick one and watch. We set them up on purpose, and nothing is booked."
      back={toVisits}
    >
      <ChoiceList>
        {kinds.map((kind) => (
          <ChoiceRow
            key={kind}
            name={situations[kind].name}
            answer={situations[kind].answer}
            href={`#/stopped/${kind}`}
          />
        ))}
      </ChoiceList>
    </Page>
  );
}

export function Ask({
  kind,
  start,
  sending,
}: {
  kind: Kind;
  start: () => Promise<unknown>;
  sending?: "no" | "yes";
}) {
  const situation = situations[kind];
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [checking, setChecking] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (checking) return;
    if (!password) return setProblem(passwordProblem("EMPTY"));
    setChecking(true);
    setProblem(undefined);
    try {
      await session.reauth(password);
    } catch (error) {
      setProblem(passwordProblem(codeOf(error)));
      setChecking(false);
      return;
    }
    await start();
    setChecking(false);
  };
  return (
    <Question
      title={situation.question}
      lead={situation.lead}
      onSubmit={situation.password ? submit : undefined}
      field={
        situation.password ? (
          <Password value={password} onChange={setPassword} error={problem} />
        ) : undefined
      }
      no={{ label: "No, go back", href: "#/stopped" }}
      yes={
        situation.password
          ? { label: situation.yes, type: "submit" }
          : { label: situation.yes, onClick: () => void start() }
      }
      sending={sending ?? (checking ? "yes" : undefined)}
    />
  );
}

function Running() {
  const title = "The AI agent is trying it";
  useTitle(title);
  return (
    <Waiting
      title={title}
      text="It is set up to be stopped."
      note="This takes a few seconds."
    />
  );
}

/** A situation that did not run to its end. */
export function Stuck({
  answer,
}: {
  answer: Parameters<typeof Failed>[0]["answer"];
}) {
  // These have words of their own; the rest may be the connection.
  const known = ["DEMO_BUSY", "GUEST_ENDED", "SHARING_LOCKED", "RATE_LIMITED"];
  if (known.includes(answer.failed ?? "")) return <Failed answer={answer} />;
  return (
    <Result
      icon="warn"
      title="That did not work"
      text="Check your internet connection, then try again."
      note="Nothing was booked."
      actions={{
        no: another,
        yes: { label: "Try again", onClick: answer.reset },
      }}
    />
  );
}

function Situation({ kind }: { kind: Kind }) {
  const answer = useAnswer();
  const [outcome, setOutcome] = useState<Outcome>();
  const left = useRef(new AbortController());
  useEffect(() => {
    left.current = new AbortController();
    // Leaving the page ends the demonstration.
    return () => left.current.abort();
  }, []);
  const name = names[session.who() ?? "meera"];
  const start = () =>
    answer.run("yes", async () => {
      setOutcome(await demonstrate(booking, kind, name, left.current.signal));
    });

  if (answer.waiting) return <AskAgain answer={answer} name={name} />;
  if (answer.sending) return <Running />;
  if (answer.failed) return <Stuck answer={answer} />;
  if (outcome) return <Shown kind={kind} outcome={outcome} />;
  return <Ask kind={kind} start={start} />;
}

export function Shown({
  kind,
  outcome,
  opened = false,
}: {
  kind: Kind;
  outcome: Outcome;
  /** A test shows the steps: it cannot press. */
  opened?: boolean;
}) {
  const [open, setOpen] = useState(opened);
  const situation = situations[kind];
  const title = outcome.accepted
    ? "This should have been refused. It was not."
    : situation.title;
  useTitle(title);
  if (outcome.accepted)
    return (
      <Result
        icon="warn"
        title={title}
        text="We stopped here and sent nothing more."
        actions={{ yes: another }}
      />
    );
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <div className={column}>
      <Panel>
        <div className="px-4 py-6 min-[760px]:px-6 min-[760px]:py-8">
          <CircleX aria-hidden="true" className="size-7" />
          <h1
            tabIndex={-1}
            className="mt-3 text-title font-semibold text-balance"
          >
            {title}
          </h1>
          <p className="mt-3 text-head leading-normal">{situation.said}</p>
        </div>
        <div className="border-t">
          <Facts
            items={situation.facts.map(([label, value]) => ({ label, value }))}
          />
        </div>
        <div className="border-t px-4 min-[760px]:px-6">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex min-h-17 w-full cursor-pointer items-center justify-between gap-4 text-left font-medium"
          >
            See each step
            <Chevron aria-hidden="true" size={22} />
          </button>
          {open && (
            <>
              <ol>
                {outcome.steps.map((step, i) => (
                  <li key={i} className="border-t py-3">
                    <p className={step.refused ? "font-medium" : undefined}>
                      {step.said}
                    </p>
                    <p className="text-muted-foreground">{step.by}</p>
                  </li>
                ))}
              </ol>
              <div className="pt-4 pb-3">
                <a
                  href={`#/developer/${outcome.workflowId}`}
                  className="inline-flex min-h-11 items-center underline"
                >
                  Open it in the developer view
                </a>
              </div>
            </>
          )}
        </div>
        <PanelBody className="border-t">
          {/* As wide as the box, as the approved picture draws it. */}
          <Button asChild size="app" className="w-full">
            <a href={another.href}>{another.label}</a>
          </Button>
          <p className="mt-4 text-muted-foreground">
            We set this up on purpose. It is a demonstration, not a fault in a
            real service.
          </p>
        </PanelBody>
      </Panel>
    </div>
  );
}
