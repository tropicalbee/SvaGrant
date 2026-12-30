import { resolve } from "node:path";

import { listenAddress } from "../../../packages/service-kit/src/listen.js";
import { limitSettings } from "../../../packages/service-kit/src/rate-limit.js";
import { buildIssuerApp } from "./app.js";

const keyDirectory = process.env.SVAGRANT_ISSUER_KEY_DIRECTORY?.trim();
const profilesFile = process.env.SVAGRANT_ISSUER_PROFILES_FILE?.trim();
const statusFile = process.env.SVAGRANT_ISSUER_STATUS_FILE?.trim();
const adminSecret = process.env.SVAGRANT_ISSUER_ADMIN_SECRET?.trim();
const offerSecret = process.env.SVAGRANT_ISSUER_OFFER_SECRET;
const address = listenAddress(process.env, "ISSUER", 3001);
const app = await buildIssuerApp({
  keyDirectory: keyDirectory || resolve(".keys"),
  ...(profilesFile ? { profilesFile } : {}),
  ...(statusFile ? { statusFile } : {}),
  ...(adminSecret ? { adminSecret } : {}),
  ...(offerSecret === undefined ? {} : { offerSecret }),
  ...limitSettings(process.env),
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
try {
  await app.listen(address);
} catch {
  await app.close();
  throw new Error("Issuer startup failed");
}
