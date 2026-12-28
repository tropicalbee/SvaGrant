import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

export function resolveTool(
  name,
  platform = process.platform,
  root = repositoryRoot,
) {
  return platform === "win32"
    ? resolve(root, ".venv", "Scripts", `${name}.exe`)
    : resolve(root, ".venv", "bin", name);
}

export function resolveInterpreter(platform, root) {
  return resolveTool("python", platform, root);
}

// Fails closed: a missing binary or a signal must never pass a check.
export function runTool(name, args, options = {}) {
  const tool = resolveTool(name, options.platform, options.root);
  const result = spawnSync(tool, args, {
    env: options.env ?? process.env,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error || result.status === null) {
    process.stderr.write(`${options.label ?? name} failed: ${tool}\n`);
    return 1;
  }
  return result.status;
}

export function runPython(args, options = {}) {
  return runTool("python", args, { ...options, label: "Python interpreter" });
}

// Node gives this module its real path but argv[1] as typed, so a checkout
// reached through a junction or symlink must be resolved before comparing.
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runPython(process.argv.slice(2));
}
