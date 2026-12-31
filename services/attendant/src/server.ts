import pg from "pg";

import { createChallengeStore } from "../../../packages/challenge-store/src/index.js";
import { surviveDatabaseLoss } from "../../../packages/service-kit/src/database.js";
import { listenAddress } from "../../../packages/service-kit/src/listen.js";
import { statusListFetch } from "../../../packages/service-kit/src/status-list.js";
import { limitSettings } from "../../../packages/service-kit/src/rate-limit.js";
import { buildAttendantApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPgRepository } from "./index.js";

const config = await loadConfig(process.env);
const fetchImpl = statusListFetch(process.env.SVAGRANT_ISSUER_URL);
const address = listenAddress(process.env, "ATTENDANT", 3004);
const connectionString = process.env.DATABASE_URL_ATTENDANT;
if (!connectionString) throw new Error("DATABASE_URL_ATTENDANT is required");
const pool = new pg.Pool({ connectionString });
const repository = createPgRepository(pool);
const challenges = createChallengeStore(pool, {
  verifierId: config.verifierId,
  ttlSeconds: 300,
});
const app = buildAttendantApp({
  config,
  repository,
  challenges,
  fetchImpl,
  ...limitSettings(process.env),
});
app.get("/healthz", () => ({ status: "ok" }));
surviveDatabaseLoss(pool, () => app.log.error("Database connection lost"));
app.addHook("onClose", () => pool.end());
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
try {
  await challenges.migrate();
  await repository.migrate();
  await app.listen(address);
} catch {
  await app.close();
  throw new Error("Attendant startup failed");
}
