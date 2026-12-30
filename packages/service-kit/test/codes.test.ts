import { randomInt } from "node:crypto";

import { expect, test, vi } from "vitest";

import { codeAlphabet, shortCode } from "../src/codes.js";

// The real randomInt, watched: one test chooses what it returns.
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, randomInt: vi.fn(real.randomInt) };
});

test("the code alphabet has no look-alike letters and no repeats", () => {
  expect(codeAlphabet).toBe("23456789ABCDEFGHJKMNPQRSTVWXYZ");
  expect(codeAlphabet).not.toMatch(/[01ILOU]/);
  expect(new Set(codeAlphabet).size).toBe(codeAlphabet.length);
});

test("a code is four characters of the alphabet", () => {
  for (let i = 0; i < 100; i += 1)
    expect(shortCode()).toMatch(/^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
});

// randomInt over exactly the alphabet's size is uniform; a remainder of a
// random byte would not be.
test("AUTH each character is one unbiased draw over the whole alphabet", () => {
  const draws = [0, 29, 8, 1];
  const mocked = vi.mocked<(max: number) => number>(randomInt);
  mocked.mockClear();
  for (const draw of draws) mocked.mockReturnValueOnce(draw);
  expect(shortCode()).toBe("2ZA3");
  expect(mocked.mock.calls).toEqual([[30], [30], [30], [30]]);
});
