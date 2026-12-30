import { scryptSync } from "node:crypto";

import { expect, test } from "vitest";

import { hashPassword, verifyPassword } from "../src/passwords.js";

const password = "maple-river-42";
const options = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

// A hash that would match, made without the length rules of hashPassword.
function encode(value: string): string {
  const salt = Buffer.alloc(16, 0xab);
  const key = scryptSync(value, salt, 32, options);
  return `scrypt$32768$8$1$${salt.toString("hex")}$${key.toString("hex")}`;
}

test("AUTH a hash is scrypt with a fresh salt and verifies only its password", async () => {
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  expect(first).toMatch(/^scrypt\$32768\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  expect(second).not.toBe(first);
  expect(first).not.toContain(password);
  expect(await verifyPassword(password, first)).toBe(true);
  expect(await verifyPassword("maple-river-43", first)).toBe(false);
});

test("AUTH a password of 1 to 256 characters is accepted and no other", async () => {
  await expect(hashPassword("")).rejects.toThrow("Invalid password");
  await expect(hashPassword("a".repeat(257))).rejects.toThrow(
    "Invalid password",
  );
  await expect(hashPassword(42 as never)).rejects.toThrow("Invalid password");
  const longest = "a".repeat(256);
  expect(await verifyPassword(longest, await hashPassword(longest))).toBe(true);
  for (const refused of ["", "a".repeat(257)])
    expect(await verifyPassword(refused, encode(refused))).toBe(false);
  expect(await verifyPassword(42 as never, encode(password))).toBe(false);
});

// Each is a true hash of the password with one thing changed, so only the
// format check can refuse it.
const good = encode(password);
const [, , , , salt, key] = good.split("$");
test.each([
  ["another scheme", good.replace("scrypt", "bcrypt")],
  ["another N", good.replace("$32768$", "$16384$")],
  ["another r", good.replace("$8$", "$4$")],
  ["another p", good.replace("$1$", "$2$")],
  ["an extra part", `${good}$x`],
  ["an upper-case salt", good.replace(salt!, salt!.toUpperCase())],
  ["an upper-case key", good.replace(key!, key!.toUpperCase())],
  ["a short key", good.slice(0, -2)],
  ["no parts", "plain-text"],
  ["no string", undefined as never],
])("AUTH a stored hash with %s is refused", async (_name, encoded) => {
  expect(await verifyPassword(password, encoded)).toBe(false);
});

test("the unchanged hash of those cases verifies", async () => {
  expect(await verifyPassword(password, good)).toBe(true);
});
