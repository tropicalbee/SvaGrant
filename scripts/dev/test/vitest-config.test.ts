import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const vitest = resolve(root, "node_modules/vitest/vitest.mjs");

function list(...options: string[]) {
  const child = spawnSync(
    process.execPath,
    [vitest, "list", "--filesOnly", ...options, "vitest-exclude/copy.test.ts"],
    { cwd: root, encoding: "utf8", windowsHide: true },
  );
  expect(child.status, child.stderr).toBe(0);
  return child.stdout;
}

test("ISSUE-044 a root vitest run skips test copies under .scratch", () => {
  const directory = resolve(root, ".scratch/vitest-exclude");
  const copy = resolve(directory, "copy.test.ts");
  // An empty config is the control: same root, without the exclusion.
  const empty = resolve(directory, "empty.config.mjs");
  mkdirSync(directory, { recursive: true });
  if (!existsSync(copy))
    writeFileSync(
      copy,
      'import { test } from "vitest";\ntest("copy", () => {});\n',
    );
  if (!existsSync(empty)) writeFileSync(empty, "export default {};\n");
  expect(list("--config", empty)).toContain("vitest-exclude/copy.test.ts");
  expect(list()).not.toContain("vitest-exclude");
}, 120000);
