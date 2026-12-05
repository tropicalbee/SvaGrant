import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { expect, test } from "vitest";

test("CONS-04 startup fails closed when the signing key file is missing", () => {
  const build = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/dev/build.mts"],
    {
      cwd: resolve("../.."),
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
    },
  );
  expect(build.status, build.stdout).toBe(0);
  const result = spawnSync(
    process.execPath,
    [resolve("../../.scratch/dev/build/services/wallet-auth/src/server.js")],
    {
      cwd: resolve("../.."),
      env: {
        ...process.env,
        SVAGRANT_WALLET_AUTH_SIGNING_JWK_FILE: resolve(
          `../../.scratch/missing-${randomUUID()}.json`,
        ),
        DATABASE_URL_WALLET_AUTH: "postgresql://unreachable",
        SVAGRANT_WALLET_SERVICE_TOKEN: `sgw_${"A".repeat(43)}`,
        SVAGRANT_WALLET_GATEWAY_URL: "http://gateway.svagrant.localhost:3000",
      },
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Wallet-auth startup failed");
  expect(result.stderr).not.toContain("sgw_");
}, 65000);
