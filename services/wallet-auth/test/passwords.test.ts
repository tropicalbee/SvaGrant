import { expect, test } from "vitest";

import { hashPassword, verifyPassword } from "../src/passwords.js";

test("CONS-05: salted scrypt verifies only the correct password", async () => {
  const password = "TEST_PRIVATE_PASSWORD_52A0";
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  expect(first === second).toBe(false);
  expect(first).toMatch(/^scrypt\$32768\$8\$1\$/);
  expect(first.includes(password)).toBe(false);
  expect(await verifyPassword(password, first)).toBe(true);
  expect(await verifyPassword("TEST_WRONG_PASSWORD", first)).toBe(false);
});

test("CONS-05: malformed or unsupported password encodings fail closed", async () => {
  const valid = await hashPassword("password");
  expect(
    await verifyPassword(
      "password",
      valid.replace("scrypt$32768$", "scrypt$1$"),
    ),
  ).toBe(false);
  expect(
    await verifyPassword("password", valid.replace("scrypt$", "other$")),
  ).toBe(false);
  for (const hash of [
    "",
    "invalid",
    "scrypt$1$8$1$aa$bb",
    "scrypt$32768$8$1$invalid$invalid",
  ]) {
    expect(await verifyPassword("password", hash)).toBe(false);
  }
});

test("CONS-05: empty oversized and non-string passwords are rejected", async () => {
  const valid = await hashPassword("password");
  for (const password of ["", "x".repeat(257), null, 123]) {
    await expect(hashPassword(password as string)).rejects.toThrow(
      "Invalid password",
    );
    expect(await verifyPassword(password as string, valid)).toBe(false);
  }
});
