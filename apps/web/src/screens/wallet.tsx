// The wallet: the question that waits, or a short list of plain choices.
import { useEffect, useState } from "react";
import { ArrowLeftRight, Clock, Lock, Users } from "lucide-react";

import { booking, session } from "@/api/browser";
import { names } from "@/api/session";
import type { Consent } from "@/api/wallet";
import { Actions } from "@/components/app/actions";
import { ChoiceList, ChoiceRow } from "@/components/app/choice-list";
import { Facts, Page, Panel, PanelBody } from "@/components/app/page";
import { Button } from "@/components/ui/button";
import {
  details,
  entries,
  holders,
  lastLine,
  passChecked,
  stamp,
  summary,
  verifier,
} from "@/booking/history";
import { codeOf } from "@/live/http";
import type { Route } from "@/route";
import { scripted } from "@/scripted/on";

import { OpenWallet } from "./open";
import {
  Failed,
  Loaded,
  Note,
  Password,
  passwordProblem,
  Question,
  Result,
  waitsForSharing,
} from "./parts";
import { Share } from "./share";
import { go, useAnswer, useLoad, useTitle } from "./use";

type Part = Extract<Route, { page: "wallet" }>["part"];

const backToWallet = { href: "#/wallet", label: "Back to the ID wallet" };

type Done = {
  what: "shared" | "said-no";
  consent: Consent;
  /** Approved before the no: an earlier try may have gone out. */
  early?: boolean;
};

export default function Wallet({ route }: { route: { part?: Part } }) {
  const [, setOpened] = useState(0);
  const who = session.who();
  const { part } = route;

  // Changing person locks this wallet first. The address is left at once: the
  // next person gets a new screen, which must not sign them out again.
  useEffect(() => {
    if (part !== "switch") return;
    // Replaced, so that "back" does not come here again.
    location.replace("#/wallet");
    if (session.who()) void session.signOut();
  }, [part]);

  if (!session.practice()) {
    go("#/start");
    return null;
  }
  if (!who || part === "switch")
    return (
      <OpenWallet
        done={() => {
          setOpened((n) => n + 1);
          go("#/wallet");
        }}
      />
    );
  // Keyed: nothing of one person stays on screen for the next.
  return <Opened key={who} name={names[who]} part={part} />;
}

function Opened({ name, part }: { name: string; part?: Part }) {
  // What was just answered, told once.
  const [done, setDone] = useState<Done>();
  const load = useLoad(async () => {
    const [stopped, pending, activity] = [
      await booking.wallet.sharingStopped(),
      await booking.wallet.pending(),
      await booking.gateway.activity(),
    ];
    return { stopped, consent: pending[0], activity };
  }, `wallet-${name}`);
  const title = `${name}’s ID wallet`;

  return (
    <Loaded
      load={load}
      title={title}
      what="Opening your ID wallet."
      rows={4}
      failure={[
        "We can’t load your ID wallet",
        "Your details have not changed.",
      ]}
    >
      {({ stopped, consent, activity }) => {
        if (done?.what === "shared") return <Shared consent={done.consent} />;
        if (done)
          return (
            <WalletSaidNo
              service={done.consent.service_id}
              early={done.early}
            />
          );
        if (part === "who") return <WhoHas activity={activity} />;
        if (part === "log") return <Log activity={activity} />;
        if (part === "stop")
          return <Stop consent={consent} reload={load.reload} done={setDone} />;
        if (consent && !stopped)
          return (
            <Share
              consent={consent}
              onShared={() => setDone({ what: "shared", consent })}
              onRefused={async () => {
                const early = await booking.refuse(consent);
                setDone({ what: "said-no", consent, early });
              }}
            />
          );
        return (
          <Home
            title={title}
            name={name}
            stopped={stopped}
            consent={consent}
            activity={activity}
            reload={load.reload}
          />
        );
      }}
    </Loaded>
  );
}

type Activity = Awaited<ReturnType<typeof booking.gateway.activity>>;

export function Home({
  title,
  name,
  stopped,
  consent,
  activity,
  reload,
}: {
  title: string;
  name: string;
  stopped: boolean;
  consent?: Consent;
  activity: Activity;
  reload: () => void;
}) {
  const [turningOn, setTurningOn] = useState(false);
  useTitle(title);
  if (turningOn)
    return (
      <TurnOn
        name={name}
        close={() => {
          setTurningOn(false);
          reload();
        }}
      />
    );
  const other = name === "Meera" ? "Tara" : "Meera";
  const kept = holders(activity).size;
  return (
    <Page
      title={title}
      lead={
        consent
          ? waitsForSharing(consent.service_id)
          : stopped
            ? undefined
            : "Nothing needs your answer right now."
      }
    >
      {stopped && (
        <Panel className="flex flex-wrap items-center gap-4 border-foreground px-4 py-5 min-[760px]:px-6">
          <Lock aria-hidden="true" className="size-6.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <h2 className="text-head font-medium">Sharing is stopped</h2>
            <p>
              Nobody gets your details until you turn sharing on again.
              {kept > 0 && ` Demo Hospital keeps the ${kept} it has.`}
            </p>
          </div>
          <Button
            size="app"
            variant="outline"
            className="w-full min-[760px]:w-auto"
            onClick={() => setTurningOn(true)}
          >
            Turn sharing on
          </Button>
        </Panel>
      )}
      <ChoiceList>
        <ChoiceRow
          icon={Users}
          name="Who has my details?"
          answer={summary(activity)}
          href="#/wallet/who"
        />
        <ChoiceRow
          icon={Clock}
          name="What happened?"
          answer={lastLine(activity, session.now())}
          href="#/wallet/log"
        />
        {!stopped && (
          <ChoiceRow
            icon={Lock}
            name="Stop all sharing"
            answer="Sharing is allowed now. Press to stop it."
            href="#/wallet/stop"
          />
        )}
        {!scripted && (
          <ChoiceRow
            icon={ArrowLeftRight}
            name="Switch to another person"
            answer={`${other} uses this wallet too, with her own password.`}
            href="#/wallet/switch"
          />
        )}
      </ChoiceList>
    </Page>
  );
}

function TurnOn({ name, close }: { name: string; close: () => void }) {
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  return (
    <Question
      title={`Is it still you, ${name}?`}
      lead="Type your password to go on."
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        if (!password) return setProblem(passwordProblem("EMPTY"));
        setBusy(true);
        setProblem(undefined);
        try {
          await booking.wallet.startSharing(password);
          close();
        } catch (error) {
          setProblem(passwordProblem(codeOf(error)));
          setBusy(false);
        }
      }}
      field={
        <Password value={password} onChange={setPassword} error={problem} />
      }
      no={{ label: "Go back", onClick: close }}
      yes={{ label: "Turn sharing on", type: "submit" }}
      sending={busy ? "yes" : undefined}
    />
  );
}

function WhoHas({ activity }: { activity: Activity }) {
  const title = "Who has my details?";
  useTitle(title);
  const held = holders(activity);
  return (
    <Page title={title} lead={summary(activity)} back={backToWallet}>
      <Panel>
        <Facts
          items={details.map((item) => ({
            label: item.label,
            value: held.has(item.id) ? (
              [...held.get(item.id)!].join(", ")
            ) : (
              <span className="font-normal text-muted-foreground">No one</span>
            ),
          }))}
        />
      </Panel>
      {passChecked(activity) && (
        <p>The pass desk checked your name and age. It did not keep them.</p>
      )}
      <Note>A detail you already shared can’t be taken back.</Note>
    </Page>
  );
}

function Log({ activity }: { activity: Activity }) {
  const title = "What happened?";
  useTitle(title);
  const [count, setCount] = useState(5);
  const all = entries(activity);
  return (
    <Page
      title={title}
      lead={all.length ? "The newest is on top." : "Nothing yet."}
      back={backToWallet}
    >
      <Panel>
        {all.length ? (
          <ol className="px-4 py-2 min-[760px]:px-6">
            {all.slice(0, count).map((entry, i) => (
              <li key={i} className="border-t py-4 first:border-t-0">
                <time className="block text-muted-foreground">
                  {stamp(entry.at, session.now())}
                </time>
                <span>{entry.text}</span>
              </li>
            ))}
          </ol>
        ) : (
          <PanelBody>
            <p>
              When someone asks for your details, you see it here, with your
              answer.
            </p>
          </PanelBody>
        )}
      </Panel>
      {all.length > count && (
        <Actions
          no={{ label: "Show older", onClick: () => setCount(count + 10) }}
        />
      )}
    </Page>
  );
}

export function Stop({
  consent,
  reload,
  done,
}: {
  consent?: Consent;
  reload: () => void;
  done: (answer: Done) => void;
}) {
  const answer = useAnswer();
  if (answer.failed) return <Failed answer={answer} />;
  const stopAll = () =>
    answer.run(consent ? "no" : "yes", async () => {
      await booking.wallet.stopSharing();
      if (consent) await booking.refuse(consent);
      reload();
      go("#/wallet");
    });
  if (!consent)
    return (
      <Question
        title="Stop all sharing?"
        lead="Every request for your details will be refused, until you turn sharing on again."
        back={backToWallet}
        top={
          <p className="px-4 pt-5 min-[760px]:px-6 min-[760px]:pt-6">
            Use this if you don’t trust a request. You can turn sharing on again
            at any time.
          </p>
        }
        no={{ label: "Go back", href: "#/wallet" }}
        yes={{ label: "Stop all sharing", onClick: stopAll }}
        sending={answer.sending}
        note="Details you already shared can’t be taken back."
      />
    );
  const who = verifier(consent.service_id);
  const lost =
    consent.service_id === "demo-hospital"
      ? "this visit will not be booked"
      : "you will get no pass";
  return (
    <Question
      title="You don’t trust this request?"
      lead={`Either way ${who} gets nothing, and ${lost}.`}
      back={{ href: "#/wallet", label: "Back to the question" }}
      top={
        <div className="flex flex-col gap-3 px-4 pt-5 min-[760px]:px-6 min-[760px]:pt-6">
          <p>
            <strong className="font-medium">Refuse only this request:</strong>{" "}
            later requests still reach you.
          </p>
          <p>
            <strong className="font-medium">Stop all sharing:</strong> every
            later request is refused too, until you turn sharing on again.
          </p>
        </div>
      }
      no={{ label: "Stop all sharing", onClick: stopAll }}
      yes={{
        label: "Refuse only this request",
        onClick: () =>
          answer.run("yes", async () => {
            const early = await booking.refuse(consent);
            done({ what: "said-no", consent, early });
          }),
      }}
      sending={answer.sending}
    />
  );
}

export function Shared({ consent }: { consent: Consent }) {
  const hospital = consent.service_id === "demo-hospital";
  return (
    <Result
      icon="ok"
      title={
        hospital
          ? "Done. The hospital has your name and date of birth."
          : "Done. The pass desk checked your name and age."
      }
      text={
        hospital
          ? "The AI agent did not see them. Your ID number, address, gender and home state were not sent."
          : "It did not keep them. Your date of birth, ID number, address, gender and home state were not sent."
      }
      note={
        hospital
          ? "One step is left: confirm your visit."
          : "One step is left: say yes to your pass."
      }
      actions={{
        yes: {
          label: hospital ? "Go to my visit" : "Go to my pass",
          href: `#/visits/${consent.workflow_id}`,
        },
      }}
    />
  );
}

export function WalletSaidNo({
  service,
  early,
}: {
  service: string;
  early?: boolean;
}) {
  const hospital = service === "demo-hospital";
  const text = hospital
    ? "Your visit is not booked. The hospital keeps what you wrote about the visit."
    : "You have no pass. Their visit is still booked.";
  return (
    <Result
      icon="no"
      // Never "not shared" when an earlier answer was lost.
      title={
        early
          ? "You said no"
          : hospital
            ? "Your name and date of birth were not shared"
            : "Your name and age were not shared"
      }
      text={
        early
          ? `${text} An earlier try may have reached the ${hospital ? "hospital" : "pass desk"}.`
          : text
      }
      note={
        hospital
          ? "You can ask for a new visit at any time."
          : "They can send you a new link if you change your mind."
      }
      actions={{ yes: { label: "Go to my visits", href: "#/visits" } }}
    />
  );
}
