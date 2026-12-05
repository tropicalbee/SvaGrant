import { readFile, readdir, stat } from "node:fs/promises";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { scanTranscript } from "./leak.mts";
import { privateValues } from "./private-values.mts";

function workflows(value: unknown): string[] {
  if (typeof value === "string") {
    try {
      return workflows(JSON.parse(value));
    } catch {
      return [];
    }
  }
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === "workflow_id" && typeof child === "string"
      ? [child]
      : workflows(child),
  );
}

export async function scanAgentRuns(
  directory: string,
  record: unknown,
): Promise<number> {
  const forbidden = privateValues(record);
  const workflow = (record as { workflow_id: string }).workflow_id;
  const single = (await stat(directory)).isFile();
  const files = single
    ? [{ name: basename(directory) }]
    : (await readdir(directory, { withFileTypes: true })).filter(
        (entry) => entry.isFile() && entry.name.endsWith(".jsonl"),
      );
  if (!files.length) throw new Error("No agent transcripts to scan");
  for (const file of files) {
    if (!file.name.endsWith(".jsonl"))
      throw new Error("Invalid transcript file");
    const lines = (
      await readFile(
        resolve(single ? dirname(directory) : directory, file.name),
        "utf8",
      )
    )
      .split(/\r?\n/)
      .filter((line) => line.trim());
    if (!lines.length) throw new Error("Empty agent transcript");
    const references: string[] = [];
    for (const line of lines) {
      references.push(...workflows(JSON.parse(line)));
      scanTranscript([{ body: line, headers: {} }], forbidden);
    }
    if (!references.length || references.some((id) => id !== workflow))
      throw new Error("Workflow evidence mismatch");
  }
  return files.length;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const values: unknown = JSON.parse(
      await readFile(resolve(".scratch/dev/forbidden-values.json"), "utf8"),
    );
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== "--transcript"))
      throw new Error();
    await scanAgentRuns(resolve(args[1] ?? ".scratch/agent-runs"), values);
    console.log("Agent leak scan passed");
  } catch {
    console.error("Agent leak scan failed");
    process.exitCode = 1;
  }
}
