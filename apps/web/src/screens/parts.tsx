// Pieces more than one app screen uses, and the screens for loading and failing.
import { useState } from "react";
import { EyeOff } from "lucide-react";

import { Actions, type Answer } from "@/components/app/actions";
import { LoadingPage } from "@/components/app/loading";
import { Page, Panel, PanelBody, Split } from "@/components/app/page";
import { PasswordField } from "@/components/app/password-field";
import { ResultPanel } from "@/components/app/result-panel";
import { codeOf } from "@/live/http";
import { cn } from "@/lib/utils";

import { session } from "@/api/browser";
import { ANSWER_LOST } from "@/api/checks";
import type { Persona } from "@/api/session";
import { verifier } from "@/booking/history";
import { go, useTitle, type Answering, type useLoad } from "./use";

export const muted = "text-muted-foreground";

export function Note({ children }: { children: React.ReactNode }) {
  return <p className={muted}>{children}</p>;
}

/** "Will get" beside "will not get". */
export function Gets({
  title,
  children,
  not,
  notTitle,
}: {
  title: string;
  children: React.ReactNode;
  notTitle: string;
  not: React.ReactNode;
}) {
  return (
    <Split className="border-b">
      <div className="px-4 py-5 min-[760px]:p-6">
        <h2 className="text-head font-medium">{title}</h2>
        {children}
      </div>
      <div className="bg-muted px-4 py-5 min-[760px]:p-6">
        <h2 className="flex items-center gap-3 text-head font-medium">
          <EyeOff aria-hidden="true" className="size-4 shrink-0" />
          {notTitle}
        </h2>
        <p className="mt-1">{not}</p>
      </div>
    </Split>
  );
}

export function Values({ items }: { items: [string, React.ReactNode][] }) {
  return (
    // Side by side in a short window, to keep the answers on screen.
    <dl className="mt-3 grid gap-2 min-[760px]:[@media(max-height:759px)]:grid-cols-2">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt className={muted}>{label}</dt>
          <dd className="text-head font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// A link goes somewhere or does something: never neither.
type LinkItem = { label: string } & (
  { href: string; onClick?: never } | { onClick: () => void; href?: never }
);

export function Links({ items }: { items: LinkItem[] }) {
  return (
    <ul>
      {items.map((item) => (
        <li key={item.label}>
          {item.href ? (
            <a
              href={item.href}
              className="inline-flex min-h-11 items-center underline"
            >
              {item.label}
            </a>
          ) : (
            <button
              type="button"
              onClick={item.onClick}
              className="min-h-11 cursor-pointer text-left underline underline-offset-4"
            >
              {item.label}
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

/** One question: the facts in a box, then the two answers. */
export function Question({
  title,
  lead,
  back,
  top,
  no,
  yes,
  sending,
  note,
  links,
  stop,
  field,
  onSubmit,
}: {
  title: string;
  lead?: string;
  back?: { href: string; label: string };
  top?: React.ReactNode;
  no?: Answer;
  yes?: Answer;
  sending?: "no" | "yes";
  note?: React.ReactNode;
  links?: React.ComponentProps<typeof Links>["items"];
  /** The link that ends the whole visit, under its own line. */
  stop?: string;
  field?: React.ReactNode;
  onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void;
}) {
  useTitle(title);
  const body = (
    <PanelBody className="flex flex-col gap-4 min-[760px]:[@media(max-height:759px)]:py-4">
      {field}
      <Actions no={no} yes={yes} sending={sending} />
      {note && <Note>{note}</Note>}
      {links && <Links items={links} />}
      {stop && (
        <div className="border-t pt-3">
          <Links
            items={[{ label: "Stop, I don’t want this visit", href: stop }]}
          />
        </div>
      )}
    </PanelBody>
  );
  return (
    <Page title={title} lead={lead} back={back}>
      <Panel>
        {top}
        {onSubmit ? (
          <form onSubmit={onSubmit} noValidate>
            {body}
          </form>
        ) : (
          body
        )}
      </Panel>
    </Page>
  );
}

export function Result({
  actions,
  links,
  ...props
}: Omit<React.ComponentProps<typeof ResultPanel>, "children"> & {
  actions?: { no?: Answer; yes?: Answer; sending?: "no" | "yes" };
  links?: LinkItem[];
}) {
  useTitle(props.title);
  return (
    <ResultPanel {...props}>
      {actions && <Actions {...actions} />}
      {links && <Links items={links} />}
    </ResultPanel>
  );
}

export const wrongPassword =
  "That did not work. Check it, or wait a few minutes after several tries.";

/** What to say under the password box: only one code means it was wrong. */
export function passwordProblem(code: string): string {
  if (code === "EMPTY") return "Type your password first.";
  if (code === "AUTHENTICATION_FAILED") return wrongPassword;
  if (code === "RATE_LIMITED")
    return "Too many tries. Wait a minute, then try again.";
  if (code === "DEMO_BUSY") return "The demo is busy. Please try again later.";
  if (code === "LOCAL_WALLET")
    return "This browser’s wallet did not open. Nothing was sent.";
  if (ANSWER_LOST.includes(code))
    return "We did not get an answer. Check your internet connection, then try again.";
  return "That did not work. Please try again.";
}

/** The password box of every screen that needs one. */
export function Password({
  owner = "your wallet",
  value,
  onChange,
  error,
  persona,
}: {
  /** Whose practice password to show; by default the person signed in. */
  persona?: Persona;
  owner?: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
}) {
  return (
    <PasswordField
      label={`Type ${owner} password`}
      name="password"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      error={error}
      practice={session.practicePassword(persona)}
    />
  );
}

export function CopyEnded() {
  return (
    <Result
      icon="no"
      title="Your practice copy has ended"
      text="It was cleared after a day, with everything in it."
      actions={{ yes: { label: "Start a new one", href: "#/start" } }}
    />
  );
}

export function Busy() {
  return (
    <Result
      icon="warn"
      title="The demo is busy"
      text="Too many people are trying it right now."
      note="Please come back later today. You can still look at how it works."
      actions={{ yes: { label: "See how it works", href: "#how" } }}
    />
  );
}

/** A request waits, but this wallet shares nothing now. */
export const waitsForSharing = (service: string) =>
  `${verifier(service)} is waiting for your answer. Turn sharing on to see it.`;

export const openWallet = { label: "Open my ID wallet", href: "#/wallet" };

export function SharingStopped({
  text,
  note,
}: {
  text: string;
  note?: string;
}) {
  return (
    <Result
      icon="warn"
      title="Sharing is stopped"
      text={text}
      note={note}
      actions={{ yes: openWallet }}
    />
  );
}

/** After an answer that the server did not take. */
export function Failed({
  answer,
  service = "demo-hospital",
}: {
  answer: Pick<Answering, "failed" | "reset">;
  /** Who was sent the details, for a refusal of them. */
  service?: "demo-hospital" | "demo-attendant";
}) {
  if (answer.failed === "DEMO_BUSY") return <Busy />;
  if (answer.failed === "GUEST_ENDED") return <CopyEnded />;
  if (answer.failed === "SHARING_LOCKED")
    return (
      <SharingStopped
        text="Nothing was sent."
        note="Turn sharing on in your ID wallet, then answer."
      />
    );
  if (answer.failed === "REJECTED") {
    const [who, nothing, got] =
      service === "demo-hospital"
        ? ["The hospital", "Nothing was booked.", "your name and date of birth"]
        : [
            "The pass desk",
            "No pass was made.",
            "your name and proof that you are 18 or older",
          ];
    return (
      <Result
        icon="warn"
        title={`${who} could not accept your digital ID`}
        text={nothing}
        note={`It did receive ${got}.`}
        actions={{ yes: { label: "Go to my visits", href: "#/visits" } }}
      />
    );
  }
  // A lost answer may have arrived: claim nothing about what changed.
  return [...ANSWER_LOST, "PRESENTATION_FAILED"].includes(
    answer.failed ?? "",
  ) ? (
    <Result
      icon="warn"
      title="We did not get an answer"
      text="Check your internet connection. The next screen shows what was done."
      actions={{ yes: { label: "Check again", onClick: answer.reset } }}
    />
  ) : (
    <Result
      icon="warn"
      title="That did not work"
      text="Your answer was not taken, so nothing changed."
      actions={{ yes: { label: "Try again", onClick: answer.reset } }}
    />
  );
}

/** "Is it still you?": the answer waits until the password is typed again. */
export function AskAgain({
  answer,
  name,
  lead = "Type your password, and your answer is sent.",
  go: goLabel = "Send my answer",
}: {
  answer: Answering;
  name: string;
  lead?: string;
  go?: string;
}) {
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!password) return setProblem(passwordProblem("EMPTY"));
    setBusy(true);
    setProblem(undefined);
    try {
      await session.reauth(password);
    } catch (error) {
      setProblem(passwordProblem(codeOf(error)));
      setBusy(false);
      return;
    }
    const { side, work } = answer.waiting!;
    await answer.run(side, work);
    setBusy(false);
  };
  return (
    <Question
      title={`Is it still you, ${name}?`}
      lead={lead}
      onSubmit={send}
      field={
        <Password value={password} onChange={setPassword} error={problem} />
      }
      no={{ label: "Go back", onClick: answer.reset }}
      yes={{ label: goLabel, type: "submit" }}
      sending={busy ? "yes" : undefined}
      note="We ask again if you typed it more than 5 minutes ago."
    />
  );
}

// Loading, slow, ended, signed out and "did not load", for every screen that
// asks the server.
export function Loaded<T>({
  load,
  title,
  what,
  rows,
  here,
  wide,
  failure = ["We can’t load your visits", "Your visits have not changed."],
  children,
}: {
  /** What did not load, and what did not change. */
  failure?: [string, string];
  load: ReturnType<typeof useLoad<T>>;
  title: string;
  what: string;
  rows?: number;
  /** This is the visits page itself. */
  here?: boolean;
  wide?: boolean;
  children: (data: T) => React.ReactNode;
}) {
  useTitle(title);
  const { data, error, slow } = load;
  if (error === "GUEST_ENDED") return <CopyEnded />;
  if (error === "SIGNED_OUT") {
    go(session.practice() ? "#/wallet" : "#/start");
    return null;
  }
  if (data !== undefined) return <>{children(data)}</>;
  if (error === "NOT_FOUND")
    return (
      <Result
        icon="no"
        title="This page does not exist"
        text="The address may have a typing mistake, or the page has moved."
        actions={{ yes: { label: "Go to my visits", href: "#/visits" } }}
      />
    );
  if (error)
    return (
      <Result
        icon="warn"
        title={failure[0]}
        text="Check your internet connection, then try again."
        note={failure[1]}
        actions={{ yes: { label: "Try again", onClick: load.reload } }}
      />
    );
  if (slow) return <Slow retry={here ? load.reload : undefined} />;
  return <LoadingPage title={title} what={what} rows={rows} wide={wide} />;
}

export function Slow({
  answered,
  retry,
}: {
  answered?: boolean;
  /** Loads again, where a way to the visits would lead to this page. */
  retry?: () => void;
}) {
  return (
    <Result
      icon="busy"
      status
      title="This takes longer than usual"
      text={
        answered
          ? "We are still waiting for the hospital."
          : retry
            ? "We are still loading."
            : "We are still waiting for an answer from the server."
      }
      note={
        answered
          ? "You can close this page. Your answer is saved, and you find the visit under Home."
          : "You can close this page and come back later."
      }
      actions={{
        no: retry
          ? { label: "Try again", onClick: retry }
          : { label: "Go to my visits", href: "#/visits" },
      }}
    />
  );
}

export const boxed = cn("px-4 py-5 min-[760px]:p-6 flex flex-col gap-4");
