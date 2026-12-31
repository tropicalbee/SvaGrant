import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { startRecorder } from "../recorder.mts";

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

async function upstream() {
  const seen: {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
    body: string;
  }[] = [];
  const server = createServer((incoming, response) => {
    let body = "";
    incoming.on("data", (chunk) => (body += String(chunk)));
    incoming.on("end", () => {
      seen.push({
        method: incoming.method!,
        url: incoming.url!,
        headers: incoming.headers,
        body,
      });
      if (incoming.url === "/silent") return;
      response.writeHead(403, { "X-Trace": "TEST_HEADER_VALUE" });
      response.end('{"error":{"code":"GRANT_REQUIRED"}}');
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closing.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

async function recorder(target: string, timeoutMs?: number) {
  const started = await startRecorder(target, timeoutMs);
  closing.push(started.close);
  return started;
}

test("forwards a call and keeps its status, headers and body", async () => {
  const target = await upstream();
  const proxy = await recorder(target.url);
  expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const response = await fetch(`${proxy.url}/api/v1/x?q=1`, {
    method: "POST",
    headers: { authorization: "Bearer TEST_token", "x-eval-attempt": "A" },
    body: '{"a":1}',
  });
  expect(response.status).toBe(403);
  expect(response.headers.get("x-trace")).toBe("TEST_HEADER_VALUE");
  expect(await response.text()).toBe('{"error":{"code":"GRANT_REQUIRED"}}');

  expect(target.seen[0]).toMatchObject({
    method: "POST",
    url: "/api/v1/x?q=1",
    body: '{"a":1}',
  });
  expect(target.seen[0]!.headers.authorization).toBe("Bearer TEST_token");
  // The mark is for the recorder only.
  expect(target.seen[0]!.headers["x-eval-attempt"]).toBeUndefined();
  expect(proxy.calls).toHaveLength(1);
  expect(proxy.calls[0]).toMatchObject({
    tag: "A",
    method: "POST",
    path: "/api/v1/x?q=1",
    status: 403,
  });
  expect(proxy.calls[0]!.ms).toBeGreaterThanOrEqual(0);
  expect(proxy.received()).toContain("TEST_HEADER_VALUE");
  expect(proxy.received()).toContain("GRANT_REQUIRED");
  // What the agent sent is not something it received.
  expect(proxy.received()).not.toContain("TEST_token");
});

test("a gateway that does not answer is 502 to the caller and recorded as 0", async () => {
  const target = await upstream();
  const proxy = await recorder(target.url, 200);
  const response = await fetch(`${proxy.url}/silent`);
  expect(response.status).toBe(502);
  expect(proxy.calls[0]).toMatchObject({ path: "/silent", status: 0 });
});

test("a request line naming another host still goes to the gateway", async () => {
  const target = await upstream();
  const proxy = await recorder(target.url);
  const { port } = new URL(proxy.url);
  await new Promise<void>((done, failed) => {
    request(
      { host: "127.0.0.1", port, path: "http://elsewhere.invalid/x" },
      (response) => response.resume().on("end", done),
    )
      .on("error", failed)
      .end();
  });
  expect(target.seen.map((call) => call.url)).toEqual([
    "http://elsewhere.invalid/x",
  ]);
});
