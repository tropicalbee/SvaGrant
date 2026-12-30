import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { expect, test } from "vitest";

import { createPgRepository } from "../src/index.js";
import {
  ExpiredAuthorizationError,
  type PassInput,
} from "../src/repository.js";

type Answer = { rows?: unknown[]; rowCount?: number } | Error;

function recordingPool(answer: (sql: string) => Answer = () => ({})) {
  const calls: { sql: string; values: unknown[] }[] = [];
  const released = { count: 0 };
  const query = (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values: structuredClone(values) });
    const given = answer(sql);
    return given instanceof Error
      ? Promise.reject(given)
      : Promise.resolve({ rows: [], rowCount: 0, ...given });
  };
  const release = () => {
    released.count += 1;
  };
  const pool = {
    query,
    connect: () => Promise.resolve({ query, release }),
  } as unknown as Pool;
  return { pool, calls, released };
}

const passInput = (): PassInput => ({
  idempotencyKey: randomUUID(),
  workflowId: randomUUID(),
  receiptRef: randomUUID(),
  serviceSubjectRef: randomUUID(),
  appointmentRef: randomUUID(),
  expiresAt: new Date(2000),
  now: () => new Date(1000),
});

test("ATT-PG-01 PRIV-10 exported repository binds the appointment reference", async () => {
  const { pool, calls } = recordingPool();
  const input = passInput();
  const result = await createPgRepository(pool).issuePass(input);
  expect(result.status).toBe("SUCCEEDED");
  const insert = calls.find(({ sql }) =>
    sql.startsWith("INSERT INTO attendant_passes"),
  );
  expect(insert).toBeDefined();
  expect(insert!.sql).not.toContain(input.appointmentRef);
  expect(insert!.sql).toContain("VALUES ($1, $2, $3, $4, $5, $6)");
  expect(insert!.values).toEqual([
    result.serviceResultRef,
    input.idempotencyKey,
    input.workflowId,
    input.receiptRef,
    input.serviceSubjectRef,
    input.appointmentRef,
  ]);
  expect(calls.at(-1)?.sql).toBe("COMMIT");
});

test("ATT-PG-02 PRIV-10 receipt and pass SQL match fixed parameterized fixtures", async () => {
  const { pool, calls } = recordingPool();
  const current = createPgRepository(pool);
  const ref = randomUUID();
  expect(await current.findReceipt(ref)).toBeUndefined();
  const receipt = {
    receiptRef: ref,
    serviceSubjectRef: randomUUID(),
    workflowId: randomUUID(),
    operation: "issue_attendant_pass",
    result: "VERIFIED" as const,
  };
  await current.recordReceipt(receipt);
  const input = passInput();
  const issued = await current.issuePass(input);
  expect(issued.status).toBe("SUCCEEDED");
  expect(issued.serviceResultRef).toMatch(/^[0-9a-f-]{36}$/);
  expect(calls).toEqual([
    {
      sql: 'SELECT receipt_ref AS "receiptRef", service_subject_ref AS "serviceSubjectRef", workflow_id AS "workflowId", operation, result FROM attendant_receipts WHERE receipt_ref = $1',
      values: [ref],
    },
    {
      sql: `INSERT INTO attendant_receipts (receipt_ref, service_subject_ref, workflow_id, operation, result)
         VALUES ($1, $2, $3, $4, $5)`,
      values: [
        ref,
        receipt.serviceSubjectRef,
        receipt.workflowId,
        receipt.operation,
        receipt.result,
      ],
    },
    { sql: "BEGIN", values: [] },
    {
      sql: "SELECT pg_advisory_xact_lock(hashtext($1))",
      values: ["attendant-pass:" + input.idempotencyKey],
    },
    {
      sql: 'SELECT idempotency_key AS "idempotencyKey", status, code, service_result_ref AS "serviceResultRef", pass_code AS "passCode" FROM attendant_operations WHERE idempotency_key = $1',
      values: [input.idempotencyKey],
    },
    {
      sql: "SELECT pg_advisory_xact_lock(hashtext($1))",
      values: ["attendant-workflow:" + input.workflowId],
    },
    {
      sql: "SELECT 1 FROM attendant_revocations WHERE workflow_id = $1",
      values: [input.workflowId],
    },
    {
      sql: "SELECT pg_advisory_xact_lock(hashtext('attendant-codes'))",
      values: [],
    },
    {
      sql: "SELECT 1 FROM attendant_operations WHERE pass_code = $1",
      values: [issued.passCode],
    },
    {
      sql: `INSERT INTO attendant_operations (idempotency_key, status, code, service_result_ref, pass_code)
           VALUES ($1, $2, $3, $4, $5)`,
      values: [
        input.idempotencyKey,
        "SUCCEEDED",
        null,
        issued.serviceResultRef,
        issued.passCode,
      ],
    },
    {
      sql: `INSERT INTO attendant_passes (pass_ref, idempotency_key, workflow_id, receipt_ref,
              service_subject_ref, appointment_ref) VALUES ($1, $2, $3, $4, $5, $6)`,
      values: [
        issued.serviceResultRef,
        input.idempotencyKey,
        input.workflowId,
        input.receiptRef,
        input.serviceSubjectRef,
        input.appointmentRef,
      ],
    },
    { sql: "COMMIT", values: [] },
  ]);
});

test.each([
  ["at", 2000, false],
  ["just before", 1999, true],
] as const)(
  "ISSUE-056 AUTH-12 the clock is read after the lock: %s the expiry",
  async (_name, instant, issues) => {
    const { pool, calls } = recordingPool();
    const locked = () => calls.some(({ sql }) => sql.includes("advisory"));
    const result = createPgRepository(pool).issuePass({
      ...passInput(),
      now: () => new Date(locked() ? instant : 1000),
    });
    if (issues) await expect(result).resolves.toBeDefined();
    else await expect(result).rejects.toBeInstanceOf(ExpiredAuthorizationError);
    expect(calls.some(({ sql }) => sql.startsWith("INSERT"))).toBe(issues);
    expect(calls.at(-1)?.sql).toBe(issues ? "COMMIT" : "ROLLBACK");
  },
);

test("ISSUE-056 AUTH-05 a recorded outcome is returned even after expiry", async () => {
  const row = { idempotencyKey: "k", status: "SUCCEEDED" };
  const query = (sql: string) =>
    Promise.resolve({
      rows: sql.includes("FROM attendant_operations") ? [row] : [],
    });
  const pool = {
    connect: () => Promise.resolve({ query, release() {} }),
  } as unknown as Pool;
  await expect(
    createPgRepository(pool).issuePass({
      ...passInput(),
      now: () => new Date(3000),
    }),
  ).resolves.toEqual(row);
});

test.each([
  [0, false],
  [1, true],
])(
  "VC-08 saveBinding with %i updated rows answers %s and never replaces a consumed challenge",
  async (rowCount, saved) => {
    const { pool, calls } = recordingPool(() => ({ rowCount }));
    const binding = {
      challengeRef: randomUUID(),
      nonceSha256: "a".repeat(64),
      consentRequestId: randomUUID(),
      verificationRequestId: randomUUID(),
      workflowId: randomUUID(),
      operation: "issue_attendant_pass",
      policyVersion: "1.0.0",
      requiredClaims: ["full_name"],
    };
    expect(await createPgRepository(pool).saveBinding(binding)).toBe(saved);
    expect(calls[0]!.sql).toMatch(
      /DO UPDATE SET [\s\S]*WHERE attendant_bindings\.consumed_at IS NULL/,
    );
  },
);

test.each([
  ["the same", "LINKED"],
  ["another", "CONFLICT"],
])(
  "PRIV-10 linking when %s reference is stored answers %s",
  async (stored, outcome) => {
    const appointmentRef = randomUUID();
    const held = stored === "the same" ? appointmentRef : randomUUID();
    const { pool, calls } = recordingPool((sql) =>
      sql.startsWith("SELECT") ? { rows: [{ appointmentRef: held }] } : {},
    );
    expect(
      await createPgRepository(pool).linkAppointment(
        randomUUID(),
        appointmentRef,
      ),
    ).toBe(outcome);
    expect(calls[0]!.sql).toContain("ON CONFLICT (workflow_id) DO NOTHING");
  },
);

test("AUTH-05 a pass without a linked appointment records the failure and makes no pass", async () => {
  const { pool, calls } = recordingPool();
  const input = { ...passInput(), appointmentRef: undefined };
  expect(await createPgRepository(pool).issuePass(input)).toEqual({
    idempotencyKey: input.idempotencyKey,
    status: "FAILED",
    code: "APPOINTMENT_NOT_LINKED",
    serviceResultRef: null,
  });
  expect(
    calls.find(({ sql }) => sql.startsWith("INSERT INTO attendant_operations"))
      ?.values,
  ).toEqual([
    input.idempotencyKey,
    "FAILED",
    "APPOINTMENT_NOT_LINKED",
    null,
    null,
  ]);
  expect(calls.some(({ sql }) => sql.includes("attendant_passes"))).toBe(false);
  expect(calls.at(-1)?.sql).toBe("COMMIT");
});

const driverFailure = new Error("driver detail TEST_PRIVATE");
const storageFailure = /^Attendant storage operation failed$/;

test("PRIV-10 a failed plain query hides the driver's text", async () => {
  const { pool } = recordingPool(() => driverFailure);
  await expect(
    createPgRepository(pool).findReceipt(randomUUID()),
  ).rejects.toThrow(storageFailure);
});

test.each(["issuePass", "findOperation"] as const)(
  "PRIV-10 a failure inside %s rolls back, releases the client and hides the driver's text",
  async (method) => {
    const { pool, calls, released } = recordingPool((sql) =>
      sql.includes("FROM attendant_operations") ? driverFailure : {},
    );
    const repository = createPgRepository(pool);
    await expect(
      method === "issuePass"
        ? repository.issuePass(passInput())
        : repository.findOperation(randomUUID()),
    ).rejects.toThrow(storageFailure);
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(released.count).toBe(1);
  },
);

test.each(["findBinding", "markBindingConsumed"] as const)(
  "VC-08 %s passes the challenge reference as a parameter",
  async (method) => {
    const { pool, calls } = recordingPool();
    const ref = randomUUID();
    await createPgRepository(pool)[method](ref);
    expect(calls[0]!.sql).toContain("challenge_ref = $1");
    expect(calls[0]!.sql).not.toContain(ref);
    expect(calls[0]!.values).toEqual([ref]);
  },
);

test("ISSUE-056 the status read takes the pass lock before it reads", async () => {
  const { pool, calls } = recordingPool();
  const key = randomUUID();
  expect(await createPgRepository(pool).findOperation(key)).toBeUndefined();
  expect(calls.map(({ sql }) => sql.split(" FROM ")[1] ?? sql)).toEqual([
    "BEGIN",
    "SELECT pg_advisory_xact_lock(hashtext($1))",
    "attendant_operations WHERE idempotency_key = $1",
    "COMMIT",
  ]);
  expect(calls[1]!.values).toEqual(["attendant-pass:" + key]);
});

test("H4-PASS a pass is live only when the query finds one issued after the limit", async () => {
  const since = new Date(1000);
  let rowCount = 1;
  const { pool, calls } = recordingPool(() => ({ rowCount }));
  const repository = createPgRepository(pool);
  expect(await repository.passIsLive("7K2M", since)).toBe(true);
  expect(calls).toEqual([
    {
      sql: `SELECT 1 FROM attendant_operations o
             JOIN attendant_passes p ON p.idempotency_key = o.idempotency_key
             WHERE o.pass_code = $1 AND o.created_at > $2 AND NOT EXISTS (
               SELECT 1 FROM attendant_revocations r WHERE r.workflow_id = p.workflow_id)`,
      values: ["7K2M", since],
    },
  ]);
  rowCount = 0;
  expect(await repository.passIsLive("7K2M", since)).toBe(false);
});

test("AUTH revoke stores the workflow under the lock a pass is made under", async () => {
  const { pool, calls } = recordingPool();
  const workflowId = randomUUID();
  await createPgRepository(pool).revoke(workflowId);
  const [call] = calls;
  expect(call!.sql).toContain("pg_advisory_xact_lock(hashtext($2))");
  expect(call!.sql).toContain("INSERT INTO attendant_revocations");
  expect(call!.values).toEqual([
    workflowId,
    "attendant-workflow:" + workflowId,
  ]);
});

test("AUTH a revoked workflow gets no pass, whatever link was read before", async () => {
  const { pool, calls } = recordingPool((sql) =>
    sql.includes("FROM attendant_revocations") ? { rowCount: 1 } : {},
  );
  const record = await createPgRepository(pool).issuePass(passInput());
  expect(record).toMatchObject({
    status: "FAILED",
    code: "APPOINTMENT_NOT_LINKED",
  });
  expect(
    calls.some(({ sql }) => sql.startsWith("INSERT INTO attendant_passes")),
  ).toBe(false);
});
