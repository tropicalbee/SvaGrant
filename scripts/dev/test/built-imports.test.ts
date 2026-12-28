import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const bare = /(?:\bfrom|\bimport)\s*\(?\s*["']@svagrant\//;

function sources(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory())
        return ["node_modules", "test"].includes(entry.name)
          ? []
          : sources(path);
      return /\.m?tsx?$/.test(entry.name) ? [path] : [];
    },
  );
}

// The dev build leaves bare specifiers as they are, and plain Node cannot load
// a workspace package whose export is TypeScript source.
test("ISSUE-049 no built source imports a workspace package by name", () => {
  const files = ["services", "packages"]
    .flatMap((group) =>
      readdirSync(join(root, group)).flatMap((name) =>
        readdirSync(join(root, group, name)).includes("src")
          ? sources(`${group}/${name}/src`)
          : [],
      ),
    )
    .concat(sources("scripts/dev"), sources("scripts/story"));
  expect(files).toContain("services/hospital/src/app.ts");
  expect(
    files.filter((file) => bare.test(readFileSync(join(root, file), "utf8"))),
  ).toEqual([]);
});
