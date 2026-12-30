import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterEach, expect, test } from "vitest";

import { buildHospitalApp } from "../src/app.js";
import {
  createPgRepository,
  ExpiredAuthorizationError,
  type BookingInput,
} from "../src/repository.js";
import { makeHarness, now, nowSeconds } from "./support.js";

type Harness = Awaited<ReturnType<typeof makeHarness>>;
const open: Harness[] = [];
async function harness(options: Parameters<typeof makeHarness>[0] = {}) {
  const h = await makeHarness(options);
  open.push(h);
  return h;
}
afterEach(async () => {
  for (const h of open.splice(0)) await h.app.close();
});

test.each([
  ["at", 60_000, 403, 0],
  ["just before", 59_999, 200, 1],
] as const)(
  "ISSUE-056 AUTH-12: a booking that reaches storage %s the authorization's expiry answers accordingly",
  async (_name, delay, status, bookings) => {
    let current = now;
    const h = await harness({ now: () => current });
    const { jwt } = await h.authorization(await h.seedReceipt());
    const book = h.memory.repository.book.bind(h.memory.repository);
    h.memory.repository.book = (input) => {
      current = new Date(nowSeconds * 1000 + delay);
      return book(input);
    };
    const response = await h.execute(jwt);
    expect(response.statusCode).toBe(status);
    if (status === 403)
      expect(response.json()).toEqual({
        error: {
          code: "INVALID_AUTHORIZATION",
          message: "Operation authorization refused.",
        },
      });
    expect(h.memory.repository.bookings()).toBe(bookings);
    expect(h.memory.operations.size).toBe(bookings);
  },
);

const bookingInput = (instant: () => number): BookingInput => ({
  idempotencyKey: randomUUID(),
  receiptRef: randomUUID(),
  serviceSubjectRef: randomUUID(),
  workflowId: randomUUID(),
  slot: "slot",
  intentRef: randomUUID(),
  intentVersion: 1,
  expiresAt: new Date(2000),
  now: () => new Date(instant()),
});

// Answers every statement with no rows, except the lookups a test seeds.
function recordingPool(rows: (sql: string) => unknown[] = () => []) {
  const calls: string[] = [];
  const query = (sql: string) => {
    calls.push(sql);
    const found = rows(sql);
    return Promise.resolve({ rows: found, rowCount: found.length });
  };
  const pool = {
    query,
    connect: () => Promise.resolve({ query, release() {} }),
  } as unknown as Pool;
  return { pool, calls };
}

test("ISSUE-056 AUTH-12: the pg booking reads the clock after the locks and writes nothing when expired", async () => {
  const { pool, calls } = recordingPool();
  const locked = () => calls.some((sql) => sql.includes("hospital_bookings'"));
  await expect(
    createPgRepository(pool).book(bookingInput(() => (locked() ? 2000 : 1000))),
  ).rejects.toBeInstanceOf(ExpiredAuthorizationError);
  expect(calls.some((sql) => sql.startsWith("INSERT"))).toBe(false);
  expect(calls.at(-1)).toBe("ROLLBACK");
});

test("ISSUE-056 AUTH-05: the pg booking returns a stored record even after expiry", async () => {
  const input = bookingInput(() => 3000);
  const stored = {
    idempotencyKey: input.idempotencyKey,
    status: "SUCCEEDED",
    code: null,
    serviceResultRef: randomUUID(),
  };
  const { pool } = recordingPool((sql) =>
    sql.includes("FROM hospital_bookings WHERE idempotency_key")
      ? [
          {
            ...stored,
            receiptRef: input.receiptRef,
            serviceSubjectRef: input.serviceSubjectRef,
          },
        ]
      : [],
  );
  await expect(createPgRepository(pool).book(input)).resolves.toEqual(stored);
});

test("ISSUE-056 the status route takes the booking lock before it reads", async () => {
  const h = await harness();
  const { pool, calls } = recordingPool();
  const app = buildHospitalApp({
    config: h.config,
    repository: createPgRepository(pool),
    challenges: h.challenges,
    now: () => now,
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: `/operations/status?idempotency_key=${randomUUID()}`,
      headers: h.bearer,
    });
    expect(response.json()).toEqual({ status: "NOT_RECORDED" });
  } finally {
    await app.close();
  }
  expect(calls.map((sql) => sql.split(" FROM ")[1] ?? sql)).toEqual([
    "BEGIN",
    "SELECT pg_advisory_xact_lock(hashtext('hospital_bookings'))",
    "hospital_bookings WHERE idempotency_key = $1 AND ($2::uuid IS NULL OR workflow_id = $2)",
    "COMMIT",
  ]);
});
