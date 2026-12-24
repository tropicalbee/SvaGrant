import pg from "pg";
import { createChallengeStore } from "../../packages/challenge-store/src/index.js";
import { buildHospitalApp } from "../../services/hospital/src/app.js";
import { loadConfig } from "../../services/hospital/src/config.js";
import { createPgRepository } from "../../services/hospital/src/repository.js";
import { statusListFetch } from "./status-list.mts";
const config = await loadConfig(process.env);
const fetchImpl = statusListFetch(process.env.SVAGRANT_ISSUER_URL);
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL_HOSPITAL,
});
const repository = createPgRepository(pool);
const challenges = createChallengeStore(pool, {
  verifierId: config.verifierId,
  ttlSeconds: 300,
});
const app = buildHospitalApp({
  config,
  repository,
  challenges,
  fetchImpl,
});
app.get("/healthz", () => ({ status: "ok" }));
app.addHook("onClose", () => pool.end());
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
try {
  await challenges.migrate();
  await repository.migrate();
  await app.listen({
    host: "localhost",
    port: Number(new URL(process.env.SVAGRANT_HOSPITAL_URL!).port),
  });
} catch {
  await app.close();
  throw new Error("Hospital startup failed");
}
