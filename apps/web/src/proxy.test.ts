// The dev proxy passes on who is asking, for the limits behind it.
import { expect, test } from "vitest";

import config from "../vite.config";

test("every proxied service is told the visitor's address", () => {
  const proxies = Object.values(
    (config as { server: { proxy: Record<string, { xfwd?: boolean }> } }).server
      .proxy,
  );
  expect(proxies.length).toBeGreaterThan(0);
  for (const proxy of proxies) expect(proxy.xfwd).toBe(true);
});
