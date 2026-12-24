import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import { loadConfig } from "../../../services/hospital/src/config.js";
import { childEnvironment } from "../environment.mts";
import { setup, setupFailure } from "../setup.mts";

const directory = () => resolve(".scratch", `LIVE1-demo-${randomUUID()}`);
const rule =
  "SVAGRANT_DEMO_PASSWORD must be 8 to 64 characters from A-Z a-z 0-9 . _ -";

afterEach(() => {
  vi.unstubAllEnvs();
});

test("LIVE1-06 setup offers eight half-hour slots on the third day, accepted by the hospital loader", async () => {
  const clock = new Date("2031-12-30T23:59:00Z");
  const env = await setup(
    directory(),
    () => undefined,
    false,
    () => clock,
  );
  const config = await loadConfig(childEnvironment("hospital", env));
  expect(config.slots).toEqual(
    [
      "09:00",
      "09:30",
      "10:00",
      "10:30",
      "11:00",
      "11:30",
      "12:00",
      "12:30",
    ].map((time) => `2032-01-02T${time}:00Z`),
  );
  expect(new Set(config.slots).size).toBe(8);
  for (const slot of config.slots)
    expect(Date.parse(slot)).toBeGreaterThan(clock.getTime());
}, 60000);

test.each(["Ab1._-xy", "a".repeat(64)])(
  "LIVE1-07 an accepted demo password %s becomes Meera's and is never printed",
  async (password) => {
    vi.stubEnv("SVAGRANT_DEMO_PASSWORD", password);
    const printed: string[] = [];
    const env = await setup(directory(), (line) => printed.push(line));
    expect(env.SVAGRANT_MEERA_PASSWORD).toBe(password);
    expect(env.SVAGRANT_TARA_PASSWORD).not.toBe(password);
    expect(printed.length).toBeGreaterThan(0);
    expect(printed.join("\n")).not.toContain(password);
  },
  60000,
);

test.each([
  "",
  "short12",
  "a".repeat(65),
  "has space1",
  "has$dollar1",
  "line\nbreak123",
  "trailing123\n",
])(
  "LIVE1-07 demo password %j stops setup before anything is written",
  async (password) => {
    vi.stubEnv("SVAGRANT_DEMO_PASSWORD", password);
    const target = directory();
    const error: unknown = await setup(target, () => undefined).catch(
      (reason: unknown) => reason,
    );
    expect(error).toEqual(new Error(rule));
    expect(setupFailure(error)).toBe(rule);
    await expect(readdir(target)).rejects.toThrow("ENOENT");
  },
  60000,
);

test("LIVE1-07 other setup failures keep the generic message", () => {
  expect(setupFailure(new Error("TEST_PRIVATE_detail"))).toBe(
    "Dev setup failed (existing dev.env requires --force)",
  );
});

test("LIVE1-07 without a demo password Meera's stays random", async () => {
  vi.stubEnv("SVAGRANT_DEMO_PASSWORD", undefined);
  const first = await setup(directory(), () => undefined);
  const second = await setup(directory(), () => undefined);
  for (const env of [first, second])
    expect(env.SVAGRANT_MEERA_PASSWORD).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(first.SVAGRANT_MEERA_PASSWORD).not.toBe(
    second.SVAGRANT_MEERA_PASSWORD,
  );
}, 60000);
