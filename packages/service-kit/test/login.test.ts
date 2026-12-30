import { expect, test } from "vitest";

import {
  ACCOUNT_FAILURE_LIMIT,
  createLoginGuard,
  hashSource,
  tokenHash,
  type LoginAccount,
} from "../src/login.js";
import { hashPassword, verifyPassword } from "../src/passwords.js";

const password = "maple-river-42";
const passwordHash = await hashPassword(password);
const now = new Date("2026-12-04T00:00:00Z");

// Counting failures and setting the lock belong to each service's store. This
// one only records what the guard asks of it.
function setup() {
  const calls: string[] = [];
  const checked: string[] = [];
  const blocked = new Set<string>();
  const guard = createLoginGuard(
    {
      sourceAllowed: (_id, source) => Promise.resolve(!blocked.has(source)),
      recordFailure(id, source) {
        calls.push(`failure ${id} ${source}`);
        return Promise.resolve();
      },
      recordPairFailure(id, source) {
        calls.push(`pair ${id} ${source}`);
        return Promise.resolve();
      },
    },
    // The real check, noting which hash it was given.
    (value, encoded) => {
      checked.push(encoded);
      return verifyPassword(value, encoded);
    },
  );
  const attempt = (
    account: LoginAccount | undefined,
    value = password,
    source = "source-a",
    at = now,
  ) => guard(account, source, value, at, (found) => Promise.resolve(found.id));
  return { guard, attempt, calls, checked, blocked };
}

const account = (lockedUntil: Date | null = null): LoginAccount => ({
  id: "account-1",
  passwordHash,
  lockedUntil,
});

// Same parameters as a real hash, so the check costs the same.
const sameCost = /^scrypt\$32768\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/;

test("AUTH the right password is checked against the account and let in", async () => {
  const { attempt, calls, checked } = setup();
  expect(await attempt(account())).toBe("account-1");
  expect(checked).toEqual([passwordHash]);
  expect(calls).toEqual([]);
});

test("AUTH a wrong password and an unknown name get the same answer after one check of the same cost", async () => {
  const wrong = setup();
  const unknown = setup();
  expect(await wrong.attempt(account(), "maple-river-43")).toBeUndefined();
  expect(await unknown.attempt(undefined)).toBeUndefined();
  expect(wrong.checked).toHaveLength(1);
  expect(unknown.checked).toHaveLength(1);
  expect(unknown.checked[0]).toMatch(sameCost);
  expect(unknown.checked[0]).not.toBe(passwordHash);
});

test("AUTH a wrong password is recorded for the account and source; an unknown name records nothing", async () => {
  const { attempt, calls } = setup();
  await attempt(account(), "maple-river-43");
  await attempt(undefined);
  expect(calls).toEqual(["failure account-1 source-a"]);
});

test("AUTH a locked account refuses the right password until the lock ends", async () => {
  const { attempt, calls, checked } = setup();
  const locked = account(new Date(now.getTime() + 1));
  expect(await attempt(locked)).toBeUndefined();
  expect(checked[0]).toMatch(sameCost);
  expect(checked[0]).not.toBe(passwordHash);
  expect(calls).toEqual([]);
  expect(await attempt(account(now))).toBe("account-1");
});

test("AUTH a source that has to wait is refused and another source is not", async () => {
  const { attempt, calls, checked, blocked } = setup();
  blocked.add("source-a");
  expect(await attempt(account())).toBeUndefined();
  expect(checked[0]).not.toBe(passwordHash);
  expect(calls).toEqual([]);
  expect(await attempt(account(), password, "source-b")).toBe("account-1");
});

test("AUTH a second attempt while one is running is refused, recorded and costs a check", async () => {
  const { guard, attempt, calls, checked } = setup();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let entered = () => {};
  const inside = new Promise<void>((resolve) => (entered = resolve));
  const first = guard(account(), "source-a", password, now, async () => {
    entered();
    await held;
    return "first";
  });
  await inside;

  expect(await attempt(account())).toBeUndefined();
  expect(calls).toEqual(["pair account-1 source-a"]);
  expect(checked).toHaveLength(2);
  expect(checked[1]).toMatch(sameCost);
  expect(checked[1]).not.toBe(passwordHash);
  // Only the pair is held, not the account.
  expect(await attempt(account(), password, "source-b")).toBe("account-1");

  release();
  expect(await first).toBe("first");
  expect(await attempt(account())).toBe("account-1");
});

test("AUTH a failure after the check frees the pair", async () => {
  const { guard, attempt } = setup();
  await expect(
    guard(account(), "source-a", password, now, () =>
      Promise.reject(new Error("store down")),
    ),
  ).rejects.toThrow("store down");
  expect(await attempt(account())).toBe("account-1");
});

test("AUTH the account is locked after 20 failures", () => {
  expect(ACCOUNT_FAILURE_LIMIT).toBe(20);
});

test("AUTH a source is stored as a keyed hash", () => {
  // RFC 4231, test case 2.
  expect(hashSource("Jefe", "what do ya want for nothing?")).toBe(
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
  );
});

test("AUTH a token is stored as its SHA-256", () => {
  // FIPS 180-2, the "abc" example.
  expect(tokenHash("abc")).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});
