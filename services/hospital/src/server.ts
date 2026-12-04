import pg from "pg";

import { createChallengeStore } from "../../../packages/challenge-store/src/index.js";
import { buildHospitalApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPgRepository } from "./repository.js";

const config = await loadConfig(process.env);
const connectionString = process.env.DATABASE_URL_HOSPITAL;
if (!connectionString) throw new Error("DATABASE_URL_HOSPITAL is required");
const pool = new pg.Pool({ connectionString });
const repository = createPgRepository(pool);
const challenges = createChallengeStore(pool, {
  verifierId: config.verifierId,
  ttlSeconds: 300,
});
const app = buildHospitalApp({ config, repository, challenges });
app.addHook("onClose", () => pool.end());
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
try {
  await challenges.migrate();
  await repository.migrate();
  await app.listen({
    host: "127.0.0.1",
    port: Number(process.env.SVAGRANT_HOSPITAL_PORT ?? 3003),
  });
} catch {
  await app.close();
  throw new Error("Hospital startup failed");
}
