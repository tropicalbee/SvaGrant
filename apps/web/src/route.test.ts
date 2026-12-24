import { expect, test } from "vitest";

import { whenPresent } from "./route";

function page() {
  let heading: string | null = null;
  const watchers = new Set<() => void>();
  const used: string[] = [];
  const giveUp = whenPresent(
    () => heading,
    (changed) => {
      watchers.add(changed);
      return () => watchers.delete(changed);
    },
    (found) => used.push(found),
  );
  return {
    used,
    watchers,
    giveUp,
    render(next: string | null) {
      heading = next;
      [...watchers].forEach((changed) => changed());
    },
  };
}

test("a late screen gets focus once, when its heading exists", () => {
  const late = page();
  late.render(null);
  expect(late.used).toEqual([]);
  late.render("Wallet");
  late.render("Wallet");
  expect(late.used).toEqual(["Wallet"]);
  expect(late.watchers.size).toBe(0);
});

test("leaving before the screen arrives drops the focus", () => {
  const left = page();
  left.giveUp();
  left.render("Wallet");
  expect(left.used).toEqual([]);
});

test("a heading already there is used at once, without watching", () => {
  const used: string[] = [];
  whenPresent(
    () => "Home",
    () => {
      throw new Error("watched");
    },
    (found) => used.push(found),
  );
  expect(used).toEqual(["Home"]);
});
