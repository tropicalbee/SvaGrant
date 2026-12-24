import { expect, test } from "vitest";

import { isOutside, menuReducer, type MenuEvent } from "./menu";

test("only the button opens the menu, and it also closes it", () => {
  expect(menuReducer(false, "toggle")).toBe(true);
  expect(menuReducer(true, "toggle")).toBe(false);
});

test("every other event closes it and never opens it", () => {
  const events: MenuEvent[] = ["link", "escape", "outside", "route", "wide"];
  for (const event of events) {
    expect(menuReducer(true, event)).toBe(false);
    expect(menuReducer(false, event)).toBe(false);
  }
});

test("outside means a real target that the header does not hold", () => {
  const header = { contains: (node: string) => node === "button" };
  expect(isOutside(header, "main")).toBe(true);
  expect(isOutside(header, "button")).toBe(false);
  expect(isOutside(header, null)).toBe(false);
});
