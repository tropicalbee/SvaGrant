import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  minutesLeft,
  PERMISSIONS,
  type Action,
  type WalletState,
} from "@/wallet-data";
import { action, code, panel, panelTitle } from "./styles";

export function Permissions({
  grant,
  dispatch,
}: {
  grant: WalletState["grant"];
  dispatch: React.Dispatch<Action>;
}) {
  const { active, past } = PERMISSIONS;
  return (
    <section aria-labelledby="permissions-heading" className={cn(panel, "p-5")}>
      <h2 id="permissions-heading" className={panelTitle}>
        What you have allowed
      </h2>
      <ul className="mt-2 divide-y">
        <li className="py-3">
          <p className="font-medium">{active.text}</p>
          {grant === "revoked" ? (
            <p id="grant-status" tabIndex={-1} className="outline-none">
              Taken back <code className={code}>GRANT_REVOKED</code>
            </p>
          ) : (
            <p className="text-muted-foreground">
              {minutesLeft(active.endsAt)} minutes left. Used {active.used} of{" "}
              {active.uses}.
            </p>
          )}
          {grant === "active" && (
            <Button
              id="take-back"
              variant="outline"
              className={cn(action, "mt-3")}
              onClick={() => dispatch({ type: "ask-take-back" })}
            >
              Take it back
            </Button>
          )}
          {grant === "asking" && (
            <div
              role="group"
              aria-labelledby="take-back-question"
              className="mt-3 animate-in duration-200 fade-in"
            >
              <p id="take-back-question">
                Take it back? The agent will have to ask again.
              </p>
              <div className="mt-3 flex flex-wrap gap-3">
                <Button
                  id="take-back-yes"
                  className={action}
                  onClick={() => dispatch({ type: "take-back" })}
                >
                  Yes, take it back
                </Button>
                <Button
                  variant="outline"
                  className={action}
                  onClick={() => dispatch({ type: "keep" })}
                >
                  Keep it
                </Button>
              </div>
            </div>
          )}
        </li>
        <li className="py-3 text-muted-foreground">
          <p>{past.text}</p>
          <p>
            Used, {past.used} of {past.uses}
          </p>
        </li>
      </ul>
    </section>
  );
}
