import { expect, test } from "vitest";

import { detectMode } from "./mode";

const origin = "http://page.test";

function answering(agent: () => Response, gateway: () => Response) {
  const asked: string[] = [];
  const fetchImpl: typeof fetch = async (target) => {
    const url = String(target instanceof Request ? target.url : target);
    asked.push(url);
    return url.includes("/svc/agent/") ? agent() : gateway();
  };
  return { fetchImpl, asked };
}
const ok = () => Response.json({ status: "ok" });

test("LIVE4-17 live needs both health checks, asked once each", async () => {
  const { fetchImpl, asked } = answering(ok, ok);
  expect(await detectMode(fetchImpl, origin)).toBe("live");
  expect(asked.sort()).toEqual([
    `${origin}/svc/agent/healthz`,
    `${origin}/svc/gateway/healthz`,
  ]);
});

test("LIVE4-18 any unhealthy answer means the scripted example", async () => {
  const unhealthy = [
    () => new Response("proxy error", { status: 502 }),
    () => new Response("<!doctype html>"),
    () => Response.json({ status: "starting" }),
    () => {
      throw new TypeError("offline");
    },
  ];
  for (const bad of unhealthy) {
    expect(await detectMode(answering(bad, ok).fetchImpl, origin)).toBe(
      "scripted",
    );
    expect(await detectMode(answering(ok, bad).fetchImpl, origin)).toBe(
      "scripted",
    );
  }
});
