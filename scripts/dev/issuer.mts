import { buildIssuerApp } from "../../services/synthetic-issuer/src/app.js";
const statusFile = process.env.SVAGRANT_ISSUER_STATUS_FILE?.trim();
const app = await buildIssuerApp({
  keyDirectory: process.env.SVAGRANT_ISSUER_KEY_DIRECTORY!,
  profilesFile: process.env.SVAGRANT_ISSUER_PROFILES_FILE,
  offerSecret: process.env.SVAGRANT_ISSUER_OFFER_SECRET,
  ...(statusFile ? { statusFile } : {}),
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
await app.listen({
  host: "localhost",
  port: Number(new URL(process.env.SVAGRANT_ISSUER_URL!).port),
});
