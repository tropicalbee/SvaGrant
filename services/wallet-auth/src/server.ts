import pg from "pg";
import { surviveDatabaseLoss } from "../../../packages/service-kit/src/database.js";
import { listenAddress } from "../../../packages/service-kit/src/listen.js";
import { limitSettings } from "../../../packages/service-kit/src/rate-limit.js";
import { loadGuestConfig } from "./guests.js";
import { buildWalletAuthApp } from "./app.js";
import {
  loadGatewayConfig,
  loadIssuerConfig,
  loadSourceKey,
} from "./config.js";
import { createPgRepository } from "./repository.js";

try {
  const sourceKey = loadSourceKey(process.env);
  const gateway = await loadGatewayConfig(process.env);
  const issuer = loadIssuerConfig(process.env);
  if (!process.env.DATABASE_URL_WALLET_AUTH) throw new Error();
  const address = listenAddress(process.env, "WALLET_AUTH", 3002);
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_WALLET_AUTH,
  });
  const repository = createPgRepository(pool);
  const guests = loadGuestConfig(process.env);
  const app = buildWalletAuthApp({
    repository,
    sourceKey,
    gateway,
    issuer,
    ...(guests ? { guests } : {}),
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
    await repository.migrate();
    await app.listen(address);
  } catch {
    await app.close();
    throw new Error();
  }
} catch {
  console.error("Wallet-auth startup failed");
  process.exitCode = 1;
}
