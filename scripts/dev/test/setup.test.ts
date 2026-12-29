import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

import { venvPython } from "../python-path.mts";
import { setup } from "../setup.mts";

test("ISS-AUTH-32_PRIV-01 setup emits complete private configuration without printing values", async () => {
  const directory = resolve(".scratch", `MVP-5-setup-${randomUUID()}`);
  await mkdir(directory, { recursive: true });
  const stdout: string[] = [];
  const env = await setup(directory, (line) => stdout.push(line));
  const example = await readFile(".env.example", "utf8");
  for (const match of example.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)) {
    expect(env[match[1]!], match[1]).toBeTruthy();
  }
  expect(env.SVAGRANT_ISSUER_OFFER_SECRET).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(env.SVAGRANT_WALLET_SOURCE_KEY).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(env.SVAGRANT_WALLET_SOURCE_KEY).not.toBe(
    env.SVAGRANT_ISSUER_OFFER_SECRET,
  );
  for (const [name, prefix] of [
    ["SVAGRANT_AGENT_TOKEN", "sga_"],
    ["SVAGRANT_WALLET_SERVICE_TOKEN", "sgw_"],
    ["SVAGRANT_HOSPITAL_SERVICE_TOKEN", "sgs_"],
    ["SVAGRANT_GATEWAY_HOSPITAL_TOKEN", "sgg_"],
    ["SVAGRANT_ATTENDANT_CHECK_TOKEN", "sgc_"],
  ]) {
    const token = env[name!]!;
    expect(new RegExp(`^${prefix}[A-Za-z0-9_-]{43}$`).test(token)).toBe(true);
    expect(
      Object.values(env).includes(
        createHash("sha256").update(token).digest("hex"),
      ),
    ).toBe(true);
  }
  for (const value of Object.values(env))
    expect(stdout.join("\n").includes(value)).toBe(false);
  await expect(setup(directory, () => undefined)).rejects.toThrow(
    "already exists",
  );
  expect(await readFile(`${directory}/dev.env`, "utf8")).toContain(
    "SVAGRANT_REGISTRY_DIR=",
  );
  const validation = spawnSync(
    venvPython(resolve(".")),
    ["scripts/dev/test/registry_check.py", directory],
    { encoding: "utf8" },
  );
  expect(validation.status, validation.stderr).toBe(0);
  expect(
    Boolean(
      (await setup(directory, () => undefined, true)).SVAGRANT_AGENT_TOKEN,
    ),
  ).toBe(true);
}, 60000);
