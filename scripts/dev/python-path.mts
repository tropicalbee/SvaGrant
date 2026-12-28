import { resolve } from "node:path";

// Same rule as resolveInterpreter in ../python.mjs, which the build does not copy.
export function venvPython(root: string, platform = process.platform): string {
  return resolve(
    root,
    platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python",
  );
}
