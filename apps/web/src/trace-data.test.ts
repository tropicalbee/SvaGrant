import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import {
  AUDIT_ROWS,
  buildChain,
  CALLS,
  POLICY,
  verifyChain,
} from "./trace-data";

const read = (path: string) =>
  readFileSync(
    resolve(import.meta.dirname, "../../..", path),
    "utf8",
  ).replaceAll("\r\n", "\n");

describe("trace data", () => {
  test("POLICY is the reviewed policy file", () => {
    const file = read("policies/demo-hospital/book_appointment/1.0.0.yaml");
    expect(file.replace(/\n$/, "")).toBe(POLICY);
  });

  test("an untouched audit chain verifies", async () => {
    const chain = await buildChain(AUDIT_ROWS);
    expect(await verifyChain(chain)).toEqual({
      ok: true,
      count: AUDIT_ROWS.length,
      head: chain.at(-1)!.row_sha256,
    });
  });

  test("a changed row is found by its hash", async () => {
    const chain = await buildChain(AUDIT_ROWS);
    const row = chain[3]!;
    chain[3] = { ...row, agent_ref: "someone-else" };
    expect(await verifyChain(chain)).toEqual({
      ok: false,
      seq: 4,
      id: row.id,
      reason: "HASH_MISMATCH",
    });
  });

  test("every refusal uses a code and status the gateway has", () => {
    const source = read(
      "python/gateway/src/svagrant_gateway/registry/errors.py",
    );
    const statuses = new Map(
      [...source.matchAll(/"([A-Z_]+)": \((\d{3}),/g)].map(
        ([, code, status]) => [code!, Number(status)],
      ),
    );
    const refused = CALLS.filter((call) => call.refused);
    expect(refused.length).toBeGreaterThan(0);
    for (const call of refused) {
      expect(call.received).toMatchObject({ error: { code: call.outcome } });
      expect([call.id, statuses.get(call.outcome!)]).toEqual([
        call.id,
        call.status,
      ]);
    }
  });

  test("personal details travel only from the wallet to the hospital", () => {
    const carrying = CALLS.filter((call) => call.details !== undefined);
    expect(carrying.length).toBeGreaterThan(0);
    for (const call of carrying)
      expect([call.from, call.to]).toEqual(["wallet", "hospital"]);
  });
});
