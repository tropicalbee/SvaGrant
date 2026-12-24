// The live client with this browser behind it. Loaded only when the backend
// answers, so a scripted visit never downloads it or wallet-core.

import { WalletStore } from "@svagrant/wallet-core";

import { createLiveSession } from "./client";

export const createBrowserSession = () =>
  createLiveSession({
    fetch: (input, init) => fetch(input, init),
    origin: window.location.origin,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    openStore: (databaseName) => new WalletStore({ databaseName }),
  });
