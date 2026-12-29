import Fastify from "fastify";
import { expect, test } from "vitest";

import { createCounter, limitRequests } from "../src/rate-limit.js";

function build(trustProxy?: string) {
  let now = new Date("2026-12-04T00:00:00Z");
  const app = Fastify(trustProxy ? { trustProxy } : {});
  limitRequests(app, {
    now: () => now,
    refuse: (reply) => reply.code(429).send({ error: "RATE_LIMITED" }),
  });
  app.get("/read", () => ({}));
  app.post("/write", () => ({}));
  app.post("/sign-in", { config: { rateLimit: "sign-in" } }, () => ({}));
  app.post("/guest", { config: { rateLimit: "guest" } }, () => ({}));
  app.post("/session", { config: { rateLimit: "session" } }, () => ({}));
  app.post("/service", { config: { rateLimit: false } }, () => ({}));
  app.get("/healthz", () => ({}));
  const call = (
    method: "GET" | "POST",
    url: string,
    remoteAddress = "192.0.2.1",
    headers: Record<string, string> = {},
  ) => app.inject({ method, url, remoteAddress, headers });
  const wait = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  return { app, call, wait };
}

test.each([
  ["GET", "/read", 60, 60],
  ["POST", "/write", 20, 60],
  ["POST", "/sign-in", 5, 60],
  ["POST", "/guest", 10, 3600],
  ["POST", "/session", 10, 60],
] as const)(
  "AUTH %s %s allows %i requests in a window, then 429 with Retry-After",
  async (method, url, max, seconds) => {
    const h = build();
    for (let i = 0; i < max; i++)
      expect((await h.call(method, url)).statusCode).toBe(200);
    const refused = await h.call(method, url);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ error: "RATE_LIMITED" });
    expect(refused.headers["retry-after"]).toBe(String(seconds));
    expect((await h.call(method, url, "192.0.2.2")).statusCode).toBe(200);
    h.wait(seconds * 1000);
    expect((await h.call(method, url)).statusCode).toBe(200);
    await h.app.close();
  },
);

test("service-token routes and the health check are not limited", async () => {
  const h = build();
  for (let i = 0; i < 70; i++) {
    expect((await h.call("POST", "/service")).statusCode).toBe(200);
    expect((await h.call("GET", "/healthz")).statusCode).toBe(200);
  }
  await h.app.close();
});

test("AUTH a forwarded address is ignored unless the proxy is trusted", async () => {
  const spoof = async (h: ReturnType<typeof build>) => {
    const codes = [];
    for (let i = 0; i < 6; i++)
      codes.push(
        (
          await h.call("POST", "/sign-in", "192.0.2.9", {
            "x-forwarded-for": `198.51.100.${i}`,
          })
        ).statusCode,
      );
    await h.app.close();
    return codes;
  };
  expect((await spoof(build())).at(-1)).toBe(429);
  expect((await spoof(build("203.0.113.1"))).at(-1)).toBe(429);
  expect((await spoof(build("192.0.2.9"))).at(-1)).toBe(200);
});

test("the counter store stays bounded", () => {
  const counter = createCounter(1, 1000, 3);
  const now = new Date(0);
  for (let i = 0; i < 100; i++) counter.take(String(i), now);
  expect(counter.size()).toBe(3);
});
