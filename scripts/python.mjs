import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

export function resolveInterpreter(
  platform = process.platform,
  root = repositoryRoot,
) {
  return platform === "win32"
    ? resolve(root, ".venv", "Scripts", "python.exe")
    : resolve(root, ".venv", "bin", "python");
}

export function runPython(args, options = {}) {
  const interpreter = resolveInterpreter(options.platform, options.root);
  const result = spawnSync(interpreter, args, {
    env: options.env ?? process.env,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error || result.status === null) {
    process.stderr.write(`Python interpreter failed: ${interpreter}\n`);
    return 1;
  }
  return result.status;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runPython(process.argv.slice(2));
}
