// Which pages the scripted demo replaces with "needs the real services".
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";

import { App } from "@/App";
import { notice } from "@/components/app/brand";
import { parse } from "@/route";
import { OpenWallet } from "@/screens/open";
import Visits, { List } from "@/screens/visits";
import { Home } from "@/screens/wallet";

const mode = vi.hoisted(
  (): { scripted: boolean; hash: string; who: "meera" | null } => ({
    scripted: true,
    hash: "",
    who: "meera",
  }),
);

vi.mock("@/api/browser", () => ({
  session: {
    practicePassword: () => undefined,
    practice: () => ({}),
    who: () => mode.who,
    now: () => 0,
  },
  booking: {},
}));
vi.mock("@/scripted/on", () => ({
  get scripted() {
    return mode.scripted;
  },
}));
vi.mock("@/route", async (original) => ({
  ...(await original<typeof import("@/route")>()),
  useRoute: () => parse(mode.hash),
}));

const html = (hash: string) => {
  mode.hash = hash;
  return renderToStaticMarkup(<App />);
};

const replaced = [
  "#/join",
  "#/desk",
  "#/desk/practice",
  "#/developer",
  "#/developer/w",
  "#/stopped",
  "#/visits/w/add",
  "#/visits/w/ticket",
  "#/visits/w/stop-link",
  "#/wallet/switch",
];
const kept = ["#/start", "#/visits", "#/visits/w", "#/wallet", "#/wallet/who"];
const title = "This part needs the real services";

beforeEach(() => {
  mode.scripted = true;
});

test.each(replaced)("%s is the small screen in the scripted demo", (hash) => {
  const page = html(hash);
  expect(page).toContain(title);
  expect(page).toContain('href="#/visits"');
  expect(page).toContain(
    'href="https://github.com/tropicalbee/SvaGrant/blob/main/SETUP.md"',
  );
});

test.each(kept)("%s is its own screen in the scripted demo", (hash) => {
  expect(html(hash)).not.toContain(title);
});

test.each(replaced)("%s is its own screen otherwise", (hash) => {
  mode.scripted = false;
  expect(html(hash)).not.toContain(title);
});

test("the notice says that this is a scripted demo", () => {
  expect(notice).toBe(
    "Scripted demo with made-up people. No real servers, no AI model. Not affiliated with UIDAI or any government body.",
  );
});

const signIn = () => renderToStaticMarkup(<OpenWallet done={() => {}} />);
const wallet = () =>
  renderToStaticMarkup(
    <Home
      title="Meera’s ID wallet"
      name="Meera"
      stopped={false}
      activity={[]}
      reload={() => {}}
    />,
  );

test("the scripted demo signs in Meera only", () => {
  const page = signIn();
  expect(page).toContain("You are Meera.");
  expect(page.match(/type="radio"/g)).toHaveLength(1);
  expect(page).not.toContain("Tara");
  expect(page).not.toContain("Each person has their own password.");
  expect(page).not.toContain("grid-cols-2");
});

test("the normal sign-in offers both people", () => {
  mode.scripted = false;
  const page = signIn();
  expect(page).toContain("Who are you?</p>");
  expect(page.match(/type="radio"/g)).toHaveLength(2);
  expect(page).toContain("Each person has their own password.");
  expect(page).toContain("grid-cols-2");
});

test("the scripted wallet has no switch to another person", () => {
  expect(wallet()).not.toContain("Switch to another person");
  mode.scripted = false;
  expect(wallet()).toContain("Switch to another person");
});

test("the landing page says what the scripted demo leaves out", () => {
  const left = "This demo leaves out family";
  expect(html("")).toContain(left);
  mode.scripted = false;
  expect(html("")).not.toContain(left);
});

test("the scripted home does not lead to what needs the servers", () => {
  const home = () =>
    renderToStaticMarkup(
      <List data={{ visits: [], waiting: [], active: undefined }} />,
    );
  expect(home()).toContain('href="#/wallet"');
  expect(home()).not.toContain("#/stopped");
  mode.scripted = false;
  expect(home()).toContain('href="#/stopped"');
});

test("the home asks a signed-out person to sign in, and nobody else", () => {
  const home = () =>
    renderToStaticMarkup(<Visits route={{ page: "visits" }} />);
  expect(home()).not.toContain('name="password"');
  mode.who = null;
  expect(home()).toContain("Sign in to see your visits");
  expect(home()).toContain('name="password"');
  mode.who = "meera";
});
