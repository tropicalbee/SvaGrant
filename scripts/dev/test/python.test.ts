import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const launcher = resolve(root, "scripts/python.mjs");
const launcherUrl = new URL("../../python.mjs", import.meta.url).href;

test.each(["win32", "linux", "darwin"] as const)(
  "PYTHON-01 resolver selects the venv interpreter for %s",
  (platform) => {
    const expected =
      platform === "win32"
        ? resolve(root, ".venv/Scripts/python.exe")
        : resolve(root, ".venv/bin/python");
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { resolveInterpreter } from ${JSON.stringify(launcherUrl)}; console.log(resolveInterpreter(${JSON.stringify(platform)}, ${JSON.stringify(root)}));`,
      ],
      { cwd: root, encoding: "utf8", windowsHide: true },
    );
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe(expected);
    expect(child.stderr).toBe("");
  },
);

test("PYTHON-02 a missing interpreter exits one and names its path once", () => {
  const missingRoot = resolve(
    root,
    ".scratch",
    `missing-python-${randomUUID()}`,
  );
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { runPython } from ${JSON.stringify(launcherUrl)}; process.exitCode = runPython([], {root: ${JSON.stringify(missingRoot)}});`,
    ],
    { cwd: root, encoding: "utf8", windowsHide: true },
  );
  expect(child.status).toBe(1);
  expect(child.stdout).toBe("");
  expect(child.stderr).toBe(
    `Python interpreter failed: ${resolve(missingRoot, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python")}\n`,
  );
});

test.each([0, 7])(
  "PYTHON-03 launcher passes through real child exit %i",
  (status) => {
    const child = spawnSync(
      process.execPath,
      [launcher, "-c", `raise SystemExit(${status})`],
      {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
      },
    );
    expect(child.status).toBe(status);
    expect(child.stdout).toBe("");
    expect(child.stderr).toBe("");
  },
);
