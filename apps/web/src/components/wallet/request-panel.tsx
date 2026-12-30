import agentWaiting from "@/assets/agent-waiting.webp";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  detailNames,
  minutesLeft,
  REQUEST,
  type Action,
  type WalletState,
} from "@/wallet-data";
import { action, code, panel, panelTitle } from "./styles";

export function RequestPanel({
  state,
  dispatch,
}: {
  state: WalletState;
  dispatch: React.Dispatch<Action>;
}) {
  const { request, locked, grant } = state;
  const waiting = request === "waiting" && grant !== "revoked";
  const heading = (
    <h2
      id="request-heading"
      tabIndex={-1}
      className={cn(panelTitle, "outline-none")}
    >
      Needs your answer
    </h2>
  );

  if (!waiting) {
    return (
      <section aria-labelledby="request-heading" className={cn(panel, "p-5")}>
        {heading}
        <p className="mt-2">Nothing needs your answer.</p>
        {request === "waiting" && (
          <p className="text-muted-foreground">
            The hospital's request closed when you took the permission back.
          </p>
        )}
      </section>
    );
  }

  return (
    // The drawing is cut at its bottom edge, so it sits on a border: the
    // panel's own from 640px, its own rule on phones.
    <section
      aria-labelledby="request-heading"
      className={cn(panel, "grid overflow-hidden sm:grid-cols-[1fr_auto]")}
    >
      <div className="p-5 pb-3">
        {heading}
        <p className="mt-3 text-head">
          {REQUEST.verifier} asks for your {detailNames(REQUEST.fields)}
        </p>
        <p className="mt-2">{REQUEST.why}</p>
        <p className="text-muted-foreground">
          Open for {minutesLeft(REQUEST.closesAt)} more minutes.
        </p>
        {locked && (
          <p id="request-refused" className="mt-3 font-medium">
            Refused while sharing is locked{" "}
            <code className={code}>SHARING_LOCKED</code>
          </p>
        )}
      </div>
      <img
        src={agentWaiting}
        alt="The agent waiting, its hands beside a sealed envelope it has not opened."
        width={720}
        height={924}
        loading="lazy"
        className="h-[150px] w-auto justify-self-end border-b sm:col-start-2 sm:row-span-2 sm:row-start-1 sm:h-[200px] sm:self-end sm:border-b-0"
      />
      <div className="flex flex-wrap gap-3 p-5 pt-3 sm:col-start-1 sm:self-end">
        <Button
          variant="outline"
          className={action}
          onClick={() => dispatch({ type: "decline" })}
        >
          Decline
        </Button>
        <Button
          className={action}
          disabled={locked}
          aria-describedby={locked ? "request-refused" : undefined}
          onClick={() => dispatch({ type: "allow" })}
        >
          Allow
        </Button>
      </div>
    </section>
  );
}
