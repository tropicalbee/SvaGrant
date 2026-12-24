import { cn } from "@/lib/utils";
import type { Action, WalletState } from "@/wallet-data";
import { PasswordForm } from "./password-form";
import { panel } from "./styles";

export function LockRow({
  state,
  dispatch,
}: {
  state: WalletState;
  dispatch: React.Dispatch<Action>;
}) {
  const { locked, prompt } = state;
  return (
    <div className={cn(panel, "p-5")}>
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 id="lock-title" className="font-medium">
            Lock sharing
          </h2>
          <p id="lock-text" className="text-muted-foreground">
            Refuse every request until I unlock it.
          </p>
        </div>
        <button
          id="lock-switch"
          type="button"
          role="switch"
          aria-checked={locked}
          aria-labelledby="lock-title"
          aria-describedby="lock-text"
          onClick={() =>
            dispatch(
              locked
                ? { type: "ask-password", prompt: "unlock" }
                : { type: "lock" },
            )
          }
          className="flex h-11 w-14 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span
            className={cn(
              "flex h-7 w-12 rounded-full border-2 p-0.5 transition-colors duration-200",
              locked
                ? "border-foreground bg-foreground"
                : "border-muted-foreground",
            )}
          >
            <span
              className={cn(
                "size-5 rounded-full transition-transform duration-200",
                locked ? "translate-x-5 bg-background" : "bg-muted-foreground",
              )}
            />
          </span>
        </button>
      </div>
      {prompt === "unlock" && (
        <PasswordForm
          label="Your password"
          submit="Unlock"
          onSubmit={() => dispatch({ type: "password" })}
          onCancel={() => dispatch({ type: "cancel-password" })}
        />
      )}
    </div>
  );
}
