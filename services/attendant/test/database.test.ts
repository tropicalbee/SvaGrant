// The real pg.Pool and pg.Client against a stand-in that speaks just enough of
// PostgreSQL to connect and answer, so that its sockets can be cut.
import { createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { afterEach, expect, test, vi } from "vitest";

import { surviveDatabaseLoss } from "../../../packages/service-kit/src/database.js";

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

const message = (type: string, body: Buffer) => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const ready = message("Z", Buffer.from("I"));

async function database() {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    let started = false;
    socket.on("data", (data) => {
      if (!started) {
        started = true;
        socket.write(Buffer.concat([message("R", Buffer.alloc(4)), ready]));
      } else if (data[0] === "Q".charCodeAt(0) && !data.includes("stall"))
        socket.write(
          Buffer.concat([message("C", Buffer.from("SELECT 0\0")), ready]),
        );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const cut = () => sockets.splice(0).forEach((socket) => socket.destroy());
  closing.push(() => {
    cut();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `postgresql://u:TEST_password@127.0.0.1:${port}/d`, cut };
}

async function pool() {
  const server = await database();
  const made = new pg.Pool({ connectionString: server.url });
  closing.push(() => made.end());
  const report = vi.fn();
  return { made, report, ...server };
}

test("without the helper pg's own client error is unhandled, idle or in use", async () => {
  const { made } = await pool();
  const client = await made.connect();
  expect(() => client.emit("error", new Error("cut"))).toThrow("cut");
  client.release();
  // Idle, the client passes it on to the pool, which nobody listens to.
  expect(() => client.emit("error", new Error("cut"))).toThrow("cut");
});

test("idle connections that are cut leave the service alive and are dropped", async () => {
  const { made, report, cut } = await pool();
  surviveDatabaseLoss(made, report);
  await made.query("SELECT 1");
  expect(made.idleCount).toBe(1);
  cut();
  await vi.waitFor(() => expect(made.totalCount).toBe(0));
  expect(report).toHaveBeenCalledTimes(1);
  // The next request gets a new connection.
  await expect(made.query("SELECT 1")).resolves.toBeDefined();
});

test("a checked-out client between two queries is survived, then dropped", async () => {
  const { made, report, cut } = await pool();
  surviveDatabaseLoss(made, report);
  const client = await made.connect();
  await client.query("SELECT 1");
  cut();
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
  await expect(client.query("SELECT 1")).rejects.toThrow();
  client.release();
  expect(made.totalCount).toBe(0);
});

test("a running query still fails for its caller", async () => {
  const { made, report, cut } = await pool();
  surviveDatabaseLoss(made, report);
  const client = await made.connect();
  const running = expect(client.query("SELECT stall")).rejects.toThrow(
    "Connection terminated",
  );
  await sleep(50);
  cut();
  await running;
  client.release();
  expect(made.totalCount).toBe(0);
  expect(report).toHaveBeenCalledTimes(1);
});
