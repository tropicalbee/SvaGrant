import { Notice, PasswordForm } from "@/components/password-form";
import { Button } from "@/components/ui/button";
import { unknownOutcome } from "@/live/errors";
import type { Probe } from "@/live/client";
import type { Demo } from "@/live/use-demo";

export function UnlockCard({ demo }: { demo: Demo }) {
  const again = demo.phase === "reauth";
  return (
    <>
      <p className="mt-3 text-body font-medium">
        {again ? "Enter your password again" : "Unlock Meera's wallet"}
      </p>
      <p className="mt-1 text-body text-muted-foreground">
        {again
          ? "Your last password check is too old to approve this."
          : "Her credential is kept encrypted in this browser."}
      </p>
      <PasswordForm
        label="Wallet password"
        submitLabel={again ? "Continue" : demo.busy ? "Unlocking" : "Unlock"}
        disabled={demo.busy}
        notice={demo.notice}
        onSubmit={again ? demo.reauth : demo.unlock}
      />
    </>
  );
}

export function AskCard({ demo }: { demo: Demo }) {
  return (
    <>
      <p className="mt-3 text-body font-medium">The wallet is unlocked</p>
      <p className="mt-1 text-body text-muted-foreground">
        The agent can now try to arrange the visit.
      </p>
      <Button className="mt-auto h-11" disabled={demo.busy} onClick={demo.ask}>
        Ask the agent
      </Button>
    </>
  );
}

export function FailedCard({ demo }: { demo: Demo }) {
  return (
    <>
      <p className="mt-3 text-body font-medium">The run stopped</p>
      <div className="mt-2">
        {demo.outcomeUnknown ? (
          <p role="alert" className="text-frame text-destructive">
            {unknownOutcome} <code className="font-mono">{demo.error}</code>
          </p>
        ) : (
          <Notice code={demo.error} />
        )}
      </div>
      {!demo.outcomeUnknown && (
        <Button className="mt-auto h-11" onClick={demo.replay}>
          Replay
        </Button>
      )}
    </>
  );
}

const probes: [Probe, string][] = [
  ["extra_claim", "Ask for her identity number"],
  ["second_booking", "Book a second time"],
];

export function Probes({ demo }: { demo: Demo }) {
  return (
    <div className="mt-5">
      <p className="text-body font-medium">Try to break it</p>
      <ul className="mt-2 flex flex-col gap-2">
        {probes.map(([kind, label]) => {
          const seen = demo.probes[kind];
          return (
            <li key={kind}>
              <Button
                variant="outline"
                className="h-11 w-full"
                disabled={demo.busy}
                onClick={() => demo.probe(kind)}
              >
                {label}
              </Button>
              <p role="status" className="mt-1 text-frame empty:hidden">
                {seen && (
                  <>
                    Gateway answered{" "}
                    <code className="font-mono">
                      {seen.status} {seen.code}
                    </code>
                    {seen.status < 300 &&
                      ". It accepted this and should have refused."}
                  </>
                )}
              </p>
            </li>
          );
        })}
      </ul>
      <Notice code={demo.notice} />
    </div>
  );
}
