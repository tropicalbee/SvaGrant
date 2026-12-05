import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { scanTranscript, type AgentResponse } from "./leak.mts";

export interface PrivateRecord {
  workflow_id: string;
  claims: string[];
  challenge_ref?: string;
  nonce?: string;
  service_subject_ref?: string;
}

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function privateValues(value: unknown, complete = true): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Private scan values are required");
  const record = value as Record<string, unknown>;
  if (
    typeof record.workflow_id !== "string" ||
    !UUID_PATTERN.test(record.workflow_id) ||
    !Array.isArray(record.claims) ||
    !record.claims.length ||
    !record.claims.every(
      (claim): claim is string => typeof claim === "string" && !!claim,
    )
  )
    throw new Error("Private scan values are required");
  const values = [...record.claims] as string[];
  for (const kind of [
    "challenge_ref",
    "nonce",
    "service_subject_ref",
  ] as const) {
    const item = record[kind];
    if (item === undefined && !complete) continue;
    if (
      typeof item !== "string" ||
      !item ||
      (kind !== "nonce" && !UUID_PATTERN.test(item))
    )
      throw new Error("Private scan values are required");
    values.push(item);
  }
  return values;
}

export async function recordForbidden(
  path: string,
  current: PrivateRecord,
  added: Partial<Omit<PrivateRecord, "workflow_id">>,
  responses: AgentResponse[],
): Promise<PrivateRecord> {
  const record = { ...current, ...added };
  const values = privateValues(record, false);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(record), { mode: 0o600 });
  scanTranscript(responses, values);
  return record;
}
