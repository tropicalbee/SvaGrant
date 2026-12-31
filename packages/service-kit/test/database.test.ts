import { EventEmitter } from "node:events";
import { expect, test } from "vitest";

import { surviveDatabaseLoss } from "../src/database.js";

// What pg puts on its errors, and what must never reach a log.
const lost = () =>
  Object.assign(new Error("terminating connection to 10.1.2.3:5432"), {
    client: { password: "TEST_db_password", host: "10.1.2.3" },
  });

function watched() {
  const pool = new EventEmitter();
  const lines: unknown[][] = [];
  surviveDatabaseLoss(pool, (...args: unknown[]) => lines.push(args));
  return { pool, lines };
}

test("without the helper a lost connection is an unhandled error", () => {
  expect(() => new EventEmitter().emit("error", lost())).toThrow("terminating");
});

test("an idle client's loss, which the pool reports, is survived", () => {
  const { pool, lines } = watched();
  expect(() => pool.emit("error", lost())).not.toThrow();
  expect(lines).toEqual([[]]);
});

test("a checked-out client's loss, which only the client reports, is survived", () => {
  const { pool, lines } = watched();
  const client = new EventEmitter();
  pool.emit("connect", client);
  expect(() => client.emit("error", lost())).not.toThrow();
  expect(lines).toEqual([[]]);
});

test("one outage is reported once, and a later one again", () => {
  const { pool, lines } = watched();
  const first = new EventEmitter();
  const second = new EventEmitter();
  pool.emit("connect", first);
  pool.emit("connect", second);
  first.emit("error", lost());
  second.emit("error", lost());
  pool.emit("error", lost());
  expect(lines).toHaveLength(1);
  // The database is back: a new connection is made.
  pool.emit("connect", new EventEmitter());
  pool.emit("error", lost());
  expect(lines).toHaveLength(2);
});

test("a client that connects twice does not collect listeners", () => {
  const { pool } = watched();
  const client = new EventEmitter();
  pool.emit("connect", client);
  pool.emit("connect", client);
  expect(client.listenerCount("error")).toBe(1);
});

test("the report is given nothing of the error", () => {
  const { pool, lines } = watched();
  pool.emit("error", lost(), { password: "TEST_db_password" });
  expect(JSON.stringify(lines)).toBe("[[]]");
});
