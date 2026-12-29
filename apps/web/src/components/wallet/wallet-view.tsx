import { useEffect, useReducer } from "react";

import { initialState, PEOPLE, sharedLine, walletReducer } from "@/wallet-data";
import { History } from "./history";
import { IdCard } from "./id-card";
import { Invitation } from "./invitation";
import { LockRow } from "./lock-row";
import { People } from "./people";
import { Permissions } from "./permissions";
import { RequestPanel } from "./request-panel";
import { textButton } from "./styles";

const column = "flex min-w-0 flex-col gap-4";

export function WalletView() {
  const [state, dispatch] = useReducer(walletReducer, initialState);
  const { open, focus } = state;
  const name = PEOPLE.find((p) => p.id === open)!.name;

  useEffect(() => {
    if (focus.n) document.getElementById(focus.id)?.focus();
  }, [focus]);

  return (
    <div className="mx-auto w-full max-w-[1080px] px-4 py-8 text-body sm:px-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h1
          id="wallet-title"
          tabIndex={-1}
          className="outline-none text-title font-medium"
        >
          {name}'s wallet
        </h1>
        <div className="flex items-center gap-4">
          <span className="text-body text-muted-foreground">Sample data</span>
          <button
            type="button"
            className={textButton}
            onClick={() => dispatch({ type: "reset" })}
          >
            Reset sample
          </button>
        </div>
      </div>
      {/* Tara has her own history, and it is empty. */}
      <p className="text-muted-foreground">
        {sharedLine(open === "meera" ? state.history : [])}
      </p>
      <p role="status" className="sr-only">
        {state.said}
      </p>

      {/* DOM order is the phone order; from 1024px the people panel moves
          under the card and lock. */}
      <div className="mt-6 grid items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:grid-rows-[auto_1fr]">
        {open === "meera" ? (
          <>
            <div className={column}>
              <IdCard
                person="meera"
                history={state.history}
                locked={state.locked}
              />
              <LockRow state={state} dispatch={dispatch} />
            </div>
            <div
              className={`${column} lg:col-start-2 lg:row-span-2 lg:row-start-1`}
            >
              <RequestPanel state={state} dispatch={dispatch} />
              <Permissions grant={state.grant} dispatch={dispatch} />
              <History
                history={state.history}
                showAll={state.showAll}
                dispatch={dispatch}
              />
            </div>
          </>
        ) : (
          <>
            <IdCard person="tara" history={[]} />
            <div className="min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1">
              <Invitation invitation={state.invitation} dispatch={dispatch} />
            </div>
          </>
        )}
        <div className="min-w-0 lg:col-start-1">
          <People state={state} dispatch={dispatch} />
        </div>
      </div>
    </div>
  );
}
