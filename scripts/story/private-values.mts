import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { scanTranscript, type AgentResponse } from "./leak.mts";

export interface PersonRecord {
  claims: string[];
  challenge_ref?: string;
  nonce?: string;
  service_subject_ref?: string;
}

export interface PrivateRecord {
  workflow_id: string;
  claims: string[];
  challenge_ref?: string;
  nonce?: string;
  service_subject_ref?: string;
  // The invited person. Their values are forbidden in every agent response and in
  // everything the workflow owner reads; a decline run never fills the later refs.
  tara?: PersonRecord;
  invitation_token?: string;
  input_token?: string;
  // Department, reason and slot chosen through the private form.
  markers?: string[];
}

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INVALID = "Private scan values are required";
const REFS = ["challenge_ref", "nonce", "service_subject_ref"] as const;

function nonEmptyStrings(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((item): item is string => typeof item === "string" && !!item)
  )
    throw new Error(INVALID);
  return value;
}

function reference(kind: (typeof REFS)[number], item: unknown): string {
  if (
    typeof item !== "string" ||
    !item ||
    (kind !== "nonce" && !UUID_PATTERN.test(item))
  )
    throw new Error(INVALID);
  return item;
}

function person(
  record: Record<string, unknown>,
  complete: boolean,
  required: boolean,
): string[] {
  const values = [...nonEmptyStrings(record.claims)];
  for (const kind of REFS) {
    const item = record[kind];
    if (item === undefined && (!complete || !required)) continue;
    values.push(reference(kind, item));
  }
  return values;
}

// One person's forbidden values; a reference that does not exist yet is skipped.
export function personValues(value: PersonRecord): string[] {
  return person(value as unknown as Record<string, unknown>, false, false);
}

export function privateValues(value: unknown, complete = true): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(INVALID);
  const record = value as Record<string, unknown>;
  if (
    typeof record.workflow_id !== "string" ||
    !UUID_PATTERN.test(record.workflow_id)
  )
    throw new Error(INVALID);
  const values = person(record, complete, true);
  if (record.tara !== undefined) {
    const tara = record.tara;
    if (!tara || typeof tara !== "object" || Array.isArray(tara))
      throw new Error(INVALID);
    values.push(...person(tara as Record<string, unknown>, complete, false));
  }
  for (const kind of ["invitation_token", "input_token"] as const) {
    const item = record[kind];
    if (item === undefined) continue;
    if (typeof item !== "string" || !item) throw new Error(INVALID);
    values.push(item);
  }
  if (record.markers !== undefined)
    values.push(...nonEmptyStrings(record.markers));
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
