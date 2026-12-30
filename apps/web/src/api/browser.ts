// The session and the booking with this browser behind them. Imported by the
// app screens only, so the landing page never downloads wallet-core.
import { WalletStore } from "@svagrant/wallet-core";

import { createBooking } from "@/booking/app";

import { setPerson } from "./person";
import { createSession, names, WHO_KEY } from "./session";
import { dropLeftovers } from "./wallet";

export const session = createSession({
  fetch: (input, init) => fetch(input, init),
  origin: window.location.origin,
  storage: window.localStorage,
  openStore: (databaseName) => new WalletStore({ databaseName }),
  deleteStore: (databaseName) => void indexedDB.deleteDatabase(databaseName),
});

export const booking = createBooking(session);

void dropLeftovers(globalThis.indexedDB);

function header() {
  // A copy that has ended has nobody in it.
  const who = session.expired() ? null : session.who();
  setPerson(
    who
      ? {
          name: names[who],
          signOut: () => {
            void session.signOut();
            location.hash = "#/wallet";
          },
        }
      : null,
  );
}
session.subscribe(header);
header();

window.addEventListener("storage", (event) => {
  if (event.key !== WHO_KEY) return;
  session.follow();
  header();
});
