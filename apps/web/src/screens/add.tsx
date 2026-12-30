// The owner's side of adding someone: make a link, send it, see the answer.
// The link is a secret and lives only in this component.
import { useState } from "react";

import { booking, session } from "@/api/browser";
import { names } from "@/api/session";
import { Actions } from "@/components/app/actions";
import { Field } from "@/components/app/field";
import { Page, Panel, PanelBody } from "@/components/app/page";
import { Input } from "@/components/ui/input";
import type { VisitData } from "@/booking/app";
import { canInvite, companion } from "@/booking/state";
import { when } from "@/booking/words";
import { openAsTara } from "@/route";

import { AskAgain, Failed, Links, Note, Question, Result } from "./parts";
import { go, useAnswer, useTitle } from "./use";

type Owner = Extract<VisitData, { owner: true }>;

export function Companion({ data, inline }: { data: Owner; inline?: boolean }) {
  const state = companion(data.workflow);
  const id = data.workflow.workflow_id;
  const answer = useAnswer();
  const again = (label: string) => ({
    no: { label, href: `#/visits/${id}/add` },
  });
  const [asked, setAsked] = useState(false);
  const may = canInvite(data.workflow, session.now());
  const over = state !== "waiting" && state !== "has-pass";

  // `asked` keeps the new link on screen after the workflow shows it.
  if (!inline && (asked || (may && over)))
    return <AddSomeone data={data} onAsk={() => setAsked(true)} />;
  if (state === "none" && inline) return null;
  if (answer.waiting)
    return <AskAgain answer={answer} name={names[session.who() ?? "meera"]} />;
  if (answer.failed) return <Failed answer={answer} />;

  const link = data.workflow.invitation;
  // Only the branch's state is the owner's to know (story.md 25.14).
  const pass = data.workflow.operations.find(
    (item) => item.operation === "issue_attendant_pass",
  );
  const [heading, text] = {
    none: ["No link can be made now.", ""],
    waiting:
      link?.status === "APPROVED"
        ? [
            "Not answered yet.",
            `Your link works until ${when(link.expires_at, session.now())}.`,
          ]
        : ["They opened your link.", "Their pass is not made yet."],
    "has-pass": ["They have their pass.", "They show it at the hospital."],
    "said-no": ["They said no.", "Your visit is still booked."],
    "no-pass": ["No pass was made.", "Your visit is still booked."],
    "link-ended": pass
      ? ["Time ran out before the pass was made.", ""]
      : ["Your link has ended.", "No one used it."],
  }[state];
  const sent = state === "waiting" && link?.status === "APPROVED";
  const actions = sent ? (
    <Actions
      no={{ label: "Stop this link", href: `#/visits/${id}/stop-link` }}
    />
  ) : may && state === "said-no" ? (
    <Actions {...again("Ask someone else")} />
  ) : may && state === "link-ended" ? (
    <Actions {...again("Make a new link")} />
  ) : null;

  const block = (
    <div className="flex flex-col gap-3">
      <h2 className="text-head font-medium">Someone coming with you</h2>
      <p>
        <strong className="font-medium">{heading}</strong> {text}
      </p>
      {sent && <p>Lost the link? Stop it, then make a new one.</p>}
      {!may && over && (
        <p>At the hospital, ask the desk if they may go in with you.</p>
      )}
      {actions}
    </div>
  );
  if (inline) return block;
  return (
    <Page
      title="Someone coming with you"
      back={{ href: `#/visits/${id}`, label: "Back to your visit" }}
    >
      <Panel>
        <PanelBody>{block}</PanelBody>
      </Panel>
    </Page>
  );
}

function AddSomeone({ data, onAsk }: { data: Owner; onAsk: () => void }) {
  const id = data.workflow.workflow_id;
  const answer = useAnswer();
  const [made, setMade] = useState<{ link: string; expiresAt: string }>();
  const visit = `#/visits/${id}`;

  if (answer.waiting)
    return (
      <AskAgain
        answer={answer}
        name={names[session.who() ?? "meera"]}
        lead="Type your password to go on."
        go="Go on"
      />
    );
  if (answer.failed)
    return (
      <Result
        icon="warn"
        title="We could not make the link"
        text="Your visit is still booked. Nothing else changed."
        actions={{
          no: { label: "Go to my visit", href: visit },
          yes: { label: "Try again", onClick: answer.reset },
        }}
      />
    );
  if (made) return <SendLink {...made} visit={visit} />;

  return (
    <Question
      title="Is someone coming with you?"
      lead={
        session.practice()
          ? "They need their own pass for Demo Hospital. You are practising: next you open the link here, as Tara."
          : "They need their own pass for Demo Hospital. You send them a link, and they do the rest on their phone."
      }
      back={{ href: visit, label: "Back to your visit" }}
      top={
        <div className="border-b bg-muted px-4 py-5 min-[760px]:p-6">
          <h2 className="text-head font-medium">What stays private</h2>
          <p className="mt-1">
            They can’t see your ID details, the department or the reason for
            your visit. You can’t see their ID details.
          </p>
        </div>
      }
      no={{ label: "No, go back", href: visit }}
      yes={{
        label: "Yes, make a link",
        onClick: () =>
          answer.run("yes", async () => {
            onAsk();
            const invite = await booking.gateway.invite(id);
            setMade({
              link: `${location.origin}${location.pathname}#/join/${invite.token}`,
              expiresAt: invite.expiresAt,
            });
          }),
      }}
      sending={answer.sending}
      note="Your visit stays booked, whatever they answer."
    />
  );
}

export function SendLink({
  link,
  expiresAt,
  visit,
}: {
  link: string;
  expiresAt: string;
  visit: string;
}) {
  const title = "Send this link to the person coming with you";
  useTitle(title);
  const [copied, setCopied] = useState(false);
  const shares = typeof navigator.share === "function";
  const practising = Boolean(session.practice());
  // The token leaves the address again as soon as it is read (route.ts).
  const beTara = () => {
    openAsTara();
    go(link.slice(link.indexOf("#")));
  };
  const copy = async () => {
    await navigator.clipboard.writeText(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const copyAnswer = {
    label: copied ? "Copied" : "Copy the link",
    onClick: () => void copy(),
  };
  return (
    <Page
      title={title}
      lead={`It works for one person, until ${when(expiresAt, session.now())}.${
        practising
          ? " You are practising, so open the link here and be Tara."
          : ""
      }`}
    >
      <Panel>
        <PanelBody className="flex flex-col gap-4">
          <Field label="Your link">
            {(control) => (
              <Input
                {...control}
                readOnly
                value={link}
                onFocus={(e) => e.target.select()}
              />
            )}
          </Field>
          <Actions
            {...(practising
              ? {
                  no: copyAnswer,
                  yes: { label: "Open it and be Tara", onClick: beTara },
                }
              : shares
                ? {
                    no: copyAnswer,
                    yes: {
                      label: "Send the link",
                      onClick: () =>
                        void navigator.share({ url: link }).catch(() => {}),
                    },
                  }
                : { yes: copyAnswer })}
          />
          <p role="status" className="sr-only">
            {copied ? "Copied" : ""}
          </p>
          <p>
            <strong className="font-medium">
              Tell them the day and time yourself.
            </strong>{" "}
            The link does not show it.
          </p>
          <Note>
            Anyone who opens the link can use it. We show it only once.
          </Note>
          <Links
            items={[
              {
                label: "I’ve sent it, go to my visit",
                onClick: () => go(visit),
              },
            ]}
          />
        </PanelBody>
      </Panel>
    </Page>
  );
}
