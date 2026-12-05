import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { scanAgentRuns } from "../agent-leak.mts";
import { recordForbidden, privateValues } from "../private-values.mts";

const workflow = randomUUID();
const evidence = () => ({
  workflow_id: workflow,
  claims: ["TEST_PRIVATE_claim"],
  challenge_ref: randomUUID(),
  nonce: "TEST_PRIVATE_nonce",
  service_subject_ref: randomUUID(),
});
const clean =
  JSON.stringify({
    input: {
      messages: [
        {
          content: JSON.stringify({
            workflow_id: workflow,
            state: "COMPLETED",
          }),
        },
      ],
    },
  }) + "\n";

async function directory(): Promise<string> {
  const path = resolve(".scratch", `MVP-5-agent-scan-${randomUUID()}`);
  await mkdir(path, { recursive: true });
  return path;
}

test("PRIV-01 scans every transcript and blocks a planted claim value", async () => {
  const path = await directory();
  await writeFile(resolve(path, "clean.jsonl"), clean);
  await writeFile(
    resolve(path, "leaked.jsonl"),
    JSON.stringify({
      input: {
        messages: [
          { content: JSON.stringify({ private: "TEST_PRIVATE_claim" }) },
        ],
      },
    }) + "\n",
  );
  await expect(scanAgentRuns(path, evidence())).rejects.toThrow(
    "Agent privacy check failed",
  );
});

test("PRIV-01 scans all clean transcript files with the shared forbidden list", async () => {
  const path = await directory();
  const values = await recordForbidden(
    resolve(path, "values.json"),
    evidence(),
    {},
    [],
  );
  await writeFile(resolve(path, "first.jsonl"), clean);
  await writeFile(resolve(path, "second.jsonl"), clean);
  expect(await scanAgentRuns(path, values)).toBe(2);
  expect(await scanAgentRuns(resolve(path, "first.jsonl"), values)).toBe(1);
});

test.each(["challenge_ref", "nonce", "service_subject_ref"] as const)(
  "PRIV-01 newly captured %s value re-scans previous agent responses",
  async (kind) => {
    const path = await directory();
    const value = randomUUID();
    const file = resolve(path, "forbidden.json");
    await expect(
      recordForbidden(
        file,
        { workflow_id: workflow, claims: ["TEST_PRIVATE_claim"] },
        { [kind]: value },
        [{ body: JSON.stringify({ opaque: value }), headers: {} }],
      ),
    ).rejects.toThrow("Agent privacy check failed");
    const saved: unknown = JSON.parse(await readFile(file, "utf8"));
    expect(saved).toMatchObject({ workflow_id: workflow, [kind]: value });
  },
);

test.each(["complete", "claims-only", "stale"])(
  "PRIV-01 leak command enforces %s capture evidence",
  async (kind) => {
    const path = await directory();
    const config = resolve(path, ".scratch/dev");
    const runs = resolve(path, ".scratch/agent-runs");
    await mkdir(config, { recursive: true });
    await mkdir(runs, { recursive: true });
    const record =
      kind === "claims-only"
        ? { workflow_id: workflow, claims: ["TEST_PRIVATE_claim"] }
        : evidence();
    if (kind === "stale") record.workflow_id = randomUUID();
    await writeFile(
      resolve(config, "forbidden-values.json"),
      JSON.stringify(record),
    );
    const transcript = resolve(runs, "current.jsonl");
    await writeFile(transcript, clean);
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        resolve("scripts/story/agent-leak.mts"),
        "--transcript",
        transcript,
      ],
      { cwd: path, encoding: "utf8", windowsHide: true },
    );
    expect(result.status).toBe(kind === "complete" ? 0 : 1);
    expect(result.stdout).toBe(
      kind === "complete" ? "Agent leak scan passed\n" : "",
    );
    expect(result.stderr).toBe(
      kind === "complete" ? "" : "Agent leak scan failed\n",
    );
  },
);

test("PRIV-01 scan fails closed without transcripts or private values", async () => {
  const path = await directory();
  await expect(scanAgentRuns(path, evidence())).rejects.toThrow(
    "No agent transcripts",
  );
  await expect(scanAgentRuns(path, [])).rejects.toThrow("Private scan values");
  await writeFile(resolve(path, "empty.jsonl"), "\n");
  await expect(scanAgentRuns(path, evidence())).rejects.toThrow(
    "Empty agent transcript",
  );
});

test.each([
  "claims",
  "challenge_ref",
  "nonce",
  "service_subject_ref",
  "workflow_id",
])("PRIV-01 rejects incomplete %s evidence", async (kind) => {
  const path = await directory();
  await writeFile(resolve(path, "run.jsonl"), clean);
  const record: Record<string, unknown> = evidence();
  const incomplete = Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== kind),
  );
  expect(() => privateValues(incomplete)).toThrow("Private scan values");
  await expect(scanAgentRuns(path, incomplete)).rejects.toThrow(
    "Private scan values",
  );
});

test.each([
  JSON.stringify({ workflow_id: randomUUID() }),
  '{"state":"COMPLETED"}',
])("PRIV-01 rejects stale or unbound transcript %s", async (body) => {
  const path = await directory();
  await writeFile(resolve(path, "run.jsonl"), body + "\n");
  await expect(scanAgentRuns(path, evidence())).rejects.toThrow(
    "Workflow evidence mismatch",
  );
});

test.each(["challenge_ref", "nonce", "service_subject_ref"] as const)(
  "PRIV-01 detects planted %s in the matching workflow transcript",
  async (kind) => {
    const path = await directory();
    const record = evidence();
    await writeFile(
      resolve(path, "run.jsonl"),
      clean + JSON.stringify({ output: record[kind] }) + "\n",
    );
    await expect(scanAgentRuns(path, record)).rejects.toThrow(
      "Agent privacy check failed",
    );
  },
);
