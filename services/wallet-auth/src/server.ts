import pg from "pg";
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
  const port = Number(
    new URL(
      process.env.SVAGRANT_WALLET_AUTH_URL ??
        "http://wallet.svagrant.localhost:3002",
    ).port,
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_WALLET_AUTH,
  });
  const repository = createPgRepository(pool);
  const app = buildWalletAuthApp({ repository, sourceKey, gateway, issuer });
  app.get("/healthz", () => ({ status: "ok" }));
  app.addHook("onClose", () => pool.end());
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void app.close();
    });
  try {
    await repository.migrate();
    await app.listen({ host: "localhost", port });
  } catch {
    await app.close();
    throw new Error();
  }
} catch {
  console.error("Wallet-auth startup failed");
  process.exitCode = 1;
}
