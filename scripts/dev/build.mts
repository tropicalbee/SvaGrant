import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
const result = spawnSync(
  process.execPath,
  [
    "node_modules/typescript/bin/tsc",
    "--project",
    "scripts/tsconfig.build.json",
  ],
  { stdio: "inherit" },
);
if (result.status !== 0) process.exitCode = 1;
else {
  await mkdir(resolve(".scratch/dev/build"), { recursive: true });
  await writeFile(
    resolve(".scratch/dev/build/package.json"),
    JSON.stringify({ type: "module" }),
  );
}
