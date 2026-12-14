import { resolve } from "node:path";

import { buildIssuerApp } from "./app.js";

const statusFile = process.env.SVAGRANT_ISSUER_STATUS_FILE?.trim();
const adminSecret = process.env.SVAGRANT_ISSUER_ADMIN_SECRET?.trim();
const offerSecret = process.env.SVAGRANT_ISSUER_OFFER_SECRET;
const app = await buildIssuerApp({
  keyDirectory: resolve(".keys"),
  ...(statusFile ? { statusFile } : {}),
  ...(adminSecret ? { adminSecret } : {}),
  ...(offerSecret === undefined ? {} : { offerSecret }),
});
await app.listen({ host: "127.0.0.1", port: 3001 });
