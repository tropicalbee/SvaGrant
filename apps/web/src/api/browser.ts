// The session and the booking with this browser behind them. Imported by the
// app screens only, so the landing page never downloads wallet-core.
import { WalletStore } from "@svagrant/wallet-core";

import { createBooking } from "@/booking/app";
import { scripted } from "@/scripted/on";

import { setPerson } from "./person";
import { createSession, names, WHO_KEY } from "./session";
import { dropLeftovers } from "./wallet";

// Loaded on demand, so that the normal build does not contain it.
let answers: Promise<typeof fetch> | undefined;
const scriptedFetch: typeof fetch = async (input, init) => {
  answers ??= import("@/scripted/server").then(({ createServer }) =>
    createServer({
      storage: window.sessionStorage,
      now: Date.now,
      desk: (workflow) => {
        location.hash = `#/visits/${workflow}/ticket`;
      },
    }),
  );
  return (await answers)(input, init);
};

export const session = createSession({
  fetch: scripted ? scriptedFetch : (input, init) => fetch(input, init),
  origin: window.location.origin,
  // The scripted demo leaves nothing behind a closed tab.
  storage: scripted ? window.sessionStorage : window.localStorage,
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
