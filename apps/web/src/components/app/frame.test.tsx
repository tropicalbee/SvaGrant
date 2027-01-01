// The header on a phone, rendered to text. The media queries are classes, so
// the screenshots check what is seen at each width.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

import { Footer } from "@/components/app/brand";
import { Header } from "@/components/chrome";

import { Frame } from "./frame";

const frame = (props: Partial<React.ComponentProps<typeof Frame>>) =>
  renderToStaticMarkup(<Frame {...props}>page</Frame>);
const menuOf = (html: string) =>
  /<nav id="menu"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
const meera = { name: "Meera", face: "meera.webp" };

describe("signed in", () => {
  const html = frame({
    current: "visits",
    person: meera,
    onSignOut: () => {},
  });
  const menu = menuOf(html);

  test("the menu starts with who it is and ends with sign out", () => {
    const at = ["Signed in as", "Meera", "Home", "Dark mode", "Sign out"].map(
      (words) => menu.indexOf(words),
    );
    expect(at.every((place) => place >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  test("dark mode is a switch that says whether it is on", () => {
    expect(menu).toMatch(/role="switch"[^>]*aria-checked="false"/);
  });

  test("the face says who is signed in, the name and moon wait for width", () => {
    expect(html).toMatch(/role="img" aria-label="Signed in as Meera"/);
    expect(html).toMatch(/<span class="max-\[759px\]:hidden">Meera<\/span>/);
    expect(html).toMatch(
      /max-\[759px\]:hidden[^>]*aria-label="Use dark theme"/,
    );
  });

  test("a person with no drawn face gets the first letter", () => {
    expect(frame({ person: { name: "Tara" } })).toMatch(
      /aria-label="Signed in as Tara"[^>]*><span[^>]*>T<\/span>/,
    );
  });
});

test("nobody signed in: no face and no name in the menu", () => {
  const html = frame({ current: "visits" });
  expect(html).not.toContain("Signed in as");
  expect(menuOf(html)).toContain("Dark mode");
});

test("the desk keeps its row, having no menu", () => {
  const html = frame({
    current: "desk",
    person: { name: "Priya" },
    onSignOut: () => {},
  });
  expect(menuOf(html)).toBe("");
  expect(html).not.toContain("Signed in as");
  expect(html).not.toMatch(/max-\[759px\]:hidden/);
});

test("both footers are one line with the maker and the source code", () => {
  for (const html of [
    frame({ current: "visits" }),
    renderToStaticMarkup(<Footer />),
  ]) {
    const footer = /<footer[\s\S]*<\/footer>/.exec(html)![0];
    expect(footer).toMatch(
      /Made by <a href="https:\/\/github\.com\/tropicalbee"[^>]*>tropicalbee</,
    );
    expect(footer.match(/<a /g)).toHaveLength(2);
    expect(footer).not.toContain("<svg");
  }
});

// The app's phone header must not reach the landing page's own header.
test("the landing header keeps its moon in the row and its menu", () => {
  const html = renderToStaticMarkup(<Header />);
  expect(menuOf(html)).not.toContain("Dark mode");
  expect(html).toContain('aria-label="Use dark theme"');
  expect(html).not.toContain('hidden" aria-label="Use dark theme');
});
