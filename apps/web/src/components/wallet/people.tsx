import { Lock, LockOpen } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  PEOPLE,
  placesLeft,
  triggerId,
  type Action,
  type WalletState,
} from "@/wallet-data";
import { PasswordForm } from "./password-form";
import { panel, panelTitle } from "./styles";

const row = "flex min-h-11 w-full items-center justify-between gap-3 py-2";

export function People({
  state,
  dispatch,
}: {
  state: WalletState;
  dispatch: React.Dispatch<Action>;
}) {
  const { open, prompt } = state;
  return (
    <section aria-labelledby="people-heading" className={cn(panel, "p-5")}>
      <h2 id="people-heading" className={panelTitle}>
        People on this wallet
      </h2>
      <ul className="mt-2 divide-y">
        {PEOPLE.map(({ id, name }) => (
          <li key={id}>
            {id === open ? (
              <p id={triggerId(id)} className={cn(row, "font-medium")}>
                {name}
                <span className="flex items-center gap-2">
                  <LockOpen className="size-4" aria-hidden="true" />
                  Open
                </span>
              </p>
            ) : (
              <button
                id={triggerId(id)}
                type="button"
                aria-expanded={prompt === id}
                onClick={() => dispatch({ type: "ask-password", prompt: id })}
                className={cn(
                  row,
                  "rounded-md text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring",
                )}
              >
                <span className="underline underline-offset-4">{name}</span>
                <span className="flex items-center gap-2 text-muted-foreground">
                  <Lock className="size-4" aria-hidden="true" />
                  Locked
                </span>
              </button>
            )}
            {prompt === id && (
              <div className="pb-3">
                <PasswordForm
                  label={`${name}'s password`}
                  submit={`Open ${name}'s side`}
                  onSubmit={() => dispatch({ type: "password" })}
                  onCancel={() => dispatch({ type: "cancel-password" })}
                />
              </div>
            )}
          </li>
        ))}
        <li className={cn(row, "text-muted-foreground")}>
          {placesLeft} places left
        </li>
      </ul>
    </section>
  );
}
