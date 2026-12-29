import { expect, test } from "vitest";

import {
  headingChanges,
  invitationToken,
  parse,
  watchInvitation,
  whenPresent,
} from "./route";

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

test("only a new heading takes focus, not the first one or a redraw", () => {
  const changed = headingChanges();
  expect(changed("Book this visit?")).toBe(false);
  expect(changed("Book this visit?")).toBe(false);
  expect(changed(null)).toBe(false);
  expect(changed("Your visit is booked")).toBe(true);
});

const id = "3f2b8c1a-0d4e-4f6a-9b7c-1a2b3c4d5e6f";

test.each([
  ["", { page: "home" }],
  ["#top", { page: "home" }],
  ["#how", { page: "home" }],
  ["#faq", { page: "home" }],
  ["#/start", { page: "start" }],
  ["#/visits", { page: "visits" }],
  [`#/visits/${id}`, { page: "visits", id }],
  [`#/visits/${id}/agent`, { page: "visits", id, part: "agent" }],
  [`#/visits/${id}/so-far`, { page: "visits", id, part: "so-far" }],
  [`#/visits/${id}/add`, { page: "visits", id, part: "add" }],
  [`#/visits/${id}/ticket`, { page: "visits", id, part: "ticket" }],
  ["#/join", { page: "join" }],
  ["#/wallet", { page: "wallet" }],
  ["#/wallet/who", { page: "wallet", part: "who" }],
  ["#/wallet/log", { page: "wallet", part: "log" }],
  ["#/wallet/stop", { page: "wallet", part: "stop" }],
  ["#/wallet/switch", { page: "wallet", part: "switch" }],
  ["#/desk", { page: "desk" }],
  ["#/desk/visits", { page: "desk", part: "visits" }],
  ["#/desk/pass", { page: "desk", part: "pass" }],
  [`#/desk/visits/${id}`, { page: "desk", part: "visits", id }],
  ["#/developer", { page: "developer" }],
  [`#/developer/${id}`, { page: "developer", id }],
])("%s opens its screen", (hash, route) => {
  expect(parse(hash)).toEqual(route);
});

test.each([
  "#/",
  "#/nothing",
  "#/start/again",
  `#/visits/${id}/delete`,
  "#/visits/<script>",
  "#/wallet/keys",
  "#/desk/settings",
  "#/developer/a/b",
])("%s does not exist", (hash) => {
  expect(parse(hash)).toEqual({ page: "missing" });
});

function tab(hash: string) {
  const listeners: (() => void)[] = [];
  const replaced: string[] = [];
  const location = { hash, pathname: "/", search: "" };
  const history = {
    replaceState: (_: unknown, __: string, url: string) => {
      replaced.push(url);
      location.hash = url.slice(url.indexOf("#"));
    },
  };
  return {
    location,
    history,
    replaced,
    addEventListener: (_: "hashchange", listener: () => void) =>
      listeners.push(listener),
    go(next: string) {
      location.hash = next;
      listeners.forEach((listener) => listener());
    },
  };
}

test("AUTH: the invitation token leaves the address as soon as it is read", () => {
  const opened = tab("#/join/Qm4xT9_secret-token");
  watchInvitation(opened);
  expect(opened.location.hash).toBe("#/join");
  expect(opened.replaced).toEqual(["/#/join"]);
  expect(invitationToken()).toBe("Qm4xT9_secret-token");
});

test("AUTH: a link pasted into an open tab leaves the address too", () => {
  const open = tab("#/visits");
  watchInvitation(open);
  expect(open.replaced).toEqual([]);
  open.go("#/join/second-token");
  expect(open.location.hash).toBe("#/join");
  expect(invitationToken()).toBe("second-token");
});
