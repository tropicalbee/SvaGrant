import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { venvPython } from "../python-path.mts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const launcher = resolve(root, "scripts/python.mjs");
const launcherUrl = new URL("../../python.mjs", import.meta.url).href;
const gitleaks = resolve(root, "scripts/gitleaks.mjs");

function evaluate(code: string) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
}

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

test.each([
  ["win32", ".venv/Scripts/gitleaks.exe", ".venv/Scripts/python.exe"],
  ["linux", ".venv/bin/gitleaks", ".venv/bin/python"],
] as const)(
  "PYTHON-04 venv tool and interpreter paths for %s",
  (platform, tool, interpreter) => {
    const child = evaluate(
      `import { resolveTool, resolveInterpreter } from ${JSON.stringify(launcherUrl)}; const root = ${JSON.stringify(root)}; const platform = ${JSON.stringify(platform)}; console.log(resolveTool("gitleaks", platform, root)); console.log(resolveInterpreter(platform, root));`,
    );
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim().split("\n")).toEqual([
      resolve(root, tool),
      resolve(root, interpreter),
    ]);
    expect(venvPython(root, platform)).toBe(resolve(root, interpreter));
  },
);

test("PYTHON-05 a missing gitleaks binary exits non-zero", () => {
  const missingRoot = resolve(
    root,
    ".scratch",
    `missing-gitleaks-${randomUUID()}`,
  );
  const child = evaluate(
    `import { runTool } from ${JSON.stringify(launcherUrl)}; process.exitCode = runTool("gitleaks", ["version"], {root: ${JSON.stringify(missingRoot)}});`,
  );
  expect(child.status).toBe(1);
  expect(child.stderr).toContain("gitleaks failed: ");
});

function run(...args: string[]) {
  return spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
}

test("PYTHON-06 the secret scan CLI exits non-zero when gitleaks fails", () => {
  expect(run(gitleaks, "--svagrant-invalid-flag").status).toBeGreaterThan(0);
});

test("PYTHON-07 both launchers still run through a linked folder", () => {
  // Copies, never a link to scripts/: a recursive delete can follow the link.
  const base = resolve(root, ".scratch/python-link");
  const target = resolve(base, "target");
  const link = resolve(base, "link");
  mkdirSync(target, { recursive: true });
  for (const file of ["python.mjs", "gitleaks.mjs"])
    copyFileSync(resolve(root, "scripts", file), resolve(target, file));
  if (!existsSync(link)) symlinkSync(target, link, "junction");
  // There is no .venv beside the copies, so a launcher that runs fails.
  for (const [file, message] of [
    ["python.mjs", "Python interpreter failed: "],
    ["gitleaks.mjs", "gitleaks failed: "],
  ] as const) {
    const child = run(resolve(link, file), "version");
    expect(child.status).toBe(1);
    expect(child.stderr).toContain(message);
  }
});

test("MCP-SERVE-01 mcp:serve passes every variable the MCP server reads", () => {
  const read = (path: string) => readFileSync(resolve(root, path), "utf8");
  const [, block] = /HOST_VARIABLES = frozenset\(\s*\{([^}]*)\}/.exec(
    read("python/mcp/src/svagrant_mcp/auth.py"),
  )!;
  const needed = [...block!.matchAll(/"(\w+)"/g)].map((match) => match[1]);
  const { scripts } = JSON.parse(read("package.json")) as {
    scripts: Record<string, string>;
  };
  const [, allowed] = /\[([^\]]*)\]\.includes\(k\)/.exec(
    scripts["mcp:serve"]!,
  )!;
  expect(needed.length).toBeGreaterThan(0);
  expect(allowed!.match(/\w+/g)).toEqual(expect.arrayContaining(needed));
});
