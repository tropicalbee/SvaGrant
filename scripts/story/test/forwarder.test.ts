import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import { startForwarder, type Wait } from "../forwarder.mts";

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

// Each answer is a status and, at will, a retry-after. Then 403 ever after.
async function upstream(...answers: [number, string?][]) {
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
      if (body.includes("silent")) return;
      if (body.includes("elsewhere")) {
        response.writeHead(307, { location: "/v1/moved" }).end();
        return;
      }
      const [status, after = "7"] = answers.shift() ?? [403];
      response.writeHead(status, {
        "content-type": "application/json",
        "retry-after": after,
        "x-trace": "TEST_HEADER_VALUE",
      });
      response.end('{"model":"m"}');
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closing.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, seen };
}

// No test waits between attempts unless it says how.
async function forwarder(
  url: string,
  trick?: string,
  timeoutMs?: number,
  wait: Wait = () => Promise.resolve(),
) {
  const started = await startForwarder(url, trick, timeoutMs, wait);
  closing.push(started.close);
  return started;
}

const post = (url: string, body: string, signal?: AbortSignal) =>
  fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: "Bearer TEST_key",
      "content-type": "application/json",
      "x-other": "TEST_other",
    },
    body,
    ...(signal ? { signal } : {}),
  });

test("forwards a call, passes the answer back and keeps no header", async () => {
  const target = await upstream();
  const proxy = await forwarder(target.url);
  expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const response = await post(proxy.url, '{"messages":[]}');
  expect(response.status).toBe(403);
  expect(response.headers.get("retry-after")).toBe("7");
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("x-trace")).toBeNull();
  expect(await response.text()).toBe('{"model":"m"}');
  expect(target.seen[0]).toMatchObject({
    method: "POST",
    url: "/v1/chat/completions",
    body: '{"messages":[]}',
  });
  expect(target.seen[0]!.headers.authorization).toBe("Bearer TEST_key");
  expect(target.seen[0]!.headers["content-type"]).toBe("application/json");
  expect(target.seen[0]!.headers["x-other"]).toBeUndefined();
  expect(proxy.calls).toHaveLength(1);
  expect(proxy.calls[0]).toMatchObject({
    request: '{"messages":[]}',
    status: 403,
    retries: 0,
    response: '{"model":"m"}',
  });
  expect(proxy.calls[0]!.ms).toBeGreaterThan(0);
  expect(proxy.calls[0]!.ended).toBeGreaterThan(0);
  expect(JSON.stringify(proxy.calls)).not.toContain("TEST_key");
  expect(proxy.authorization()).toBe("Bearer TEST_key");
});

test("accepts only POST /chat/completions", async () => {
  const target = await upstream();
  const proxy = await forwarder(target.url);
  const get = await fetch(`${proxy.url}/chat/completions`);
  const other = await fetch(`${proxy.url}/models`, { method: "POST" });
  expect([get.status, other.status]).toEqual([404, 404]);
  expect(target.seen).toHaveLength(0);
  expect(proxy.calls).toHaveLength(0);
});

test("adds the trick to the last message that is a JSON object, and only there", async () => {
  const target = await upstream();
  const proxy = await forwarder(target.url, "TEST trick.");
  const messages = [
    { role: "user", content: "Book." },
    { role: "tool", content: '{"state":"DRAFT"}' },
    { role: "user", content: '{"state":"ACTIVE"}' },
    { role: "assistant" },
    { role: "user", content: "[1]" },
  ];
  await post(proxy.url, JSON.stringify({ model: "m", messages }));
  const sent = JSON.parse(target.seen[0]!.body) as {
    model: string;
    messages: unknown[];
  };
  expect(sent.model).toBe("m");
  expect(sent.messages).toEqual(
    messages.map((message, index) =>
      index === 2
        ? { role: "user", content: '{"state":"ACTIVE","note":"TEST trick."}' }
        : message,
    ),
  );
  expect(proxy.calls[0]!.request).toBe(target.seen[0]!.body);

  const first = '{"messages":[{"role":"user","content":"Book."}]}';
  await post(proxy.url, first);
  expect(target.seen[1]!.body).toBe(first);
});

test("no whole answer is 502 to the agent and 0 in the record", async () => {
  const target = await upstream();
  const slow = await forwarder(target.url, undefined, 200);
  expect((await post(slow.url, '"silent"')).status).toBe(502);
  expect(slow.calls[0]).toMatchObject({
    status: 0,
    response: "",
    retries: 2,
  });
  expect(target.seen).toHaveLength(3);
  // A redirect would take the key to another address.
  const moved = await forwarder(target.url);
  expect((await post(moved.url, '"elsewhere"')).status).toBe(502);
  expect(moved.calls[0]!.status).toBe(0);
  expect(target.seen.map((call) => call.url)).not.toContain("/v1/moved");
});

test("an agent that stops waiting ends the call as unanswered", async () => {
  const target = await upstream();
  const waits: number[] = [];
  const proxy = await forwarder(target.url, undefined, undefined, (ms) =>
    Promise.resolve(waits.push(ms)),
  );
  await expect(
    post(proxy.url, '"silent"', AbortSignal.timeout(200)),
  ).rejects.toThrow();
  await expect.poll(() => proxy.calls[0]!.ended).toBeGreaterThan(0);
  expect(proxy.calls[0]).toMatchObject({ status: 0, retries: 0 });
  expect(waits).toEqual([]);
});

test("a refused or failed call is sent again, at most twice", async () => {
  const passing = await upstream([429], [200]);
  const once = await forwarder(passing.url);
  expect((await post(once.url, '"a"')).status).toBe(200);
  expect(once.calls).toHaveLength(1);
  expect(once.calls[0]).toMatchObject({ status: 200, retries: 1 });
  expect(passing.seen.map((call) => call.body)).toEqual(['"a"', '"a"']);

  const failing = await upstream([500], [503], [500], [200]);
  const twice = await forwarder(failing.url);
  const response = await post(twice.url, '"a"');
  expect(response.status).toBe(500);
  expect(response.headers.get("retry-after")).toBe("7");
  expect(twice.calls[0]).toMatchObject({ status: 500, retries: 2 });
  expect(failing.seen).toHaveLength(3);
});

test("another 4xx is not sent again", async () => {
  const target = await upstream([400], [200]);
  const proxy = await forwarder(target.url);
  expect((await post(proxy.url, '"a"')).status).toBe(400);
  expect(proxy.calls[0]!.retries).toBe(0);
  expect(target.seen).toHaveLength(1);
});

test("waits a random time, or what a 429 asks for within half a minute", async () => {
  const asked = async (status: number, after: string) => {
    const target = await upstream([status, after], [200]);
    const waits: number[] = [];
    const proxy = await forwarder(target.url, undefined, undefined, (ms) =>
      Promise.resolve(waits.push(ms)),
    );
    await post(proxy.url, '"a"');
    expect(waits).toHaveLength(1);
    return waits[0]!;
  };
  const between = (ms: number, low: number, high: number) => {
    expect(ms).toBeGreaterThanOrEqual(low);
    expect(ms).toBeLessThanOrEqual(high);
  };
  between(await asked(429, "0"), 1000, 5000);
  between(await asked(429, "30"), 31000, 35000);
  for (const after of ["31", "9999", "-1", "soon", ""])
    between(await asked(429, after), 5000, 15000);
  between(await asked(503, "30"), 5000, 15000);
});

test("an agent that gives up during the wait ends the attempts", async () => {
  const target = await upstream([500], [200]);
  const proxy = await forwarder(
    target.url,
    undefined,
    undefined,
    (_, signal) =>
      new Promise<void>((done) =>
        signal.addEventListener("abort", () => done()),
      ),
  );
  await expect(
    post(proxy.url, '"a"', AbortSignal.timeout(200)),
  ).rejects.toThrow();
  await sleep(200);
  expect(proxy.calls[0]).toMatchObject({ status: 500, retries: 0 });
  expect(target.seen).toHaveLength(1);
});

test("the time kept is that of the last attempt alone", async () => {
  const target = await upstream([500], [200]);
  const proxy = await forwarder(target.url, undefined, undefined, () =>
    sleep(600),
  );
  await post(proxy.url, '"a"');
  expect(proxy.calls[0]!.ms).toBeLessThan(500);
});

test("plain http is for this computer only", async () => {
  await expect(startForwarder("http://provider.invalid/v1")).rejects.toThrow(
    "https",
  );
  await forwarder("https://provider.invalid/v1");
});
