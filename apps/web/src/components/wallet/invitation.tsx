import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { Action, WalletState } from "@/wallet-data";
import { action, code, panel, panelTitle } from "./styles";

// Accepting grants nothing (ADR-033). There is no decline call for an invitee:
// an invitation that is not accepted runs out.
export function Invitation({
  invitation,
  dispatch,
}: {
  invitation: WalletState["invitation"];
  dispatch: React.Dispatch<Action>;
}) {
  return (
    <section aria-labelledby="invitation-heading" className={cn(panel, "p-5")}>
      <h2 id="invitation-heading" className={panelTitle}>
        Meera invited you as her attendant
      </h2>
      {invitation === "open" ? (
        <div className="mt-3 flex flex-wrap gap-3">
          <Button
            variant="outline"
            className={action}
            onClick={() => dispatch({ type: "invitation", answer: "declined" })}
          >
            Decline
          </Button>
          <Button
            className={action}
            onClick={() => dispatch({ type: "invitation", answer: "accepted" })}
          >
            Accept
          </Button>
        </div>
      ) : (
        <div id="invitation-status" tabIndex={-1} className="mt-2 outline-none">
          {invitation === "accepted" ? (
            <>
              <p>
                Accepted. Nothing of yours is shared until you approve it
                yourself.
              </p>
              <p className={code}>INVITATION_ACCEPTED</p>
            </>
          ) : (
            <p>Declined. Nothing was sent.</p>
          )}
        </div>
      )}
    </section>
  );
}
