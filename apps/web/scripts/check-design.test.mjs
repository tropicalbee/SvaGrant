import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

import { scan, scanTree } from "./check-design.mjs";

const bad = [
  ["hex colour", "a.tsx", '<path fill="#ff0000" />'],
  ["short hex colour", "a.css", "a { color: #000; }"],
  ["rgb()", "a.css", "a { color: rgb(0 0 0); }"],
  ["oklch()", "a.css", "a { color: oklch(0.5 0 0); }"],
  ["color-mix()", "a.tsx", '"bg-[color-mix(in_oklch,var(--a),var(--b))]"'],
  ["named colour", "a.tsx", '<rect fill="white" />'],
  ["palette class", "a.tsx", '<p className="text-gray-500">'],
  ["white class", "a.tsx", '<p className="bg-white">'],
  ["colour opacity", "a.tsx", '<p className="text-foreground/60">'],
  ["border opacity", "a.tsx", '<p className="border-t-primary/40">'],
  ["opacity class", "a.tsx", '<p className="disabled:opacity-50">'],
  ["svg opacity", "a.tsx", "<path strokeOpacity={0.14} />"],
  ["named size", "a.tsx", '<p className="text-sm">'],
  ["large named size", "a.tsx", '<p className="lg:text-2xl">'],
  ["pixel size", "a.tsx", '<p className="text-[13px]">'],
  ["rem size", "a.tsx", '<p className="text-[0.8rem]">'],
  ["arbitrary property", "a.tsx", '<p className="[font-size:13px]">'],
  ["fontSize", "a.tsx", "<p style={{ fontSize: 13 }}>"],
  ["font-size", "a.css", "a { font-size: 26px; }"],
  ["font shorthand", "a.css", "a { font: 400 13px sans-serif; }"],
  ["markers outside index.css", "a.css", "/* tokens:start */\n#123456\n"],
];

test.each(bad)("refuses a %s", (_, file, text) => {
  expect(scan(file, text).length).toBeGreaterThan(0);
});

test("names the file and the line", () => {
  const [found] = scan("src/a.tsx", 'const a = 1;\nconst c = "text-sm";\n');
  expect(found).toMatch(/^src\/a\.tsx:2: font size/);
});

test("accepts tokens, links and the token block of index.css", () => {
  const fine = [
    '<a href="#/wallet" className="text-body text-muted-foreground bg-card">',
    '<a href="#faq" className="text-title text-[var(--x)] opacity-0 w-1/2">',
    '<mask><rect fill="var(--mask-show)" /></mask>',
  ].join("\n");
  expect(scan("a.tsx", fine)).toEqual([]);
  const css =
    "/* tokens:start */\n:root { --card: #ffffff; }\n/* tokens:end */";
  expect(scan("src/index.css", css)).toEqual([]);
  expect(scan("src/index.css", `${css}\na { color: #fff; }`)).toHaveLength(1);
});

test("the whole of src passes, with no exception list", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  expect(scanTree(src)).toEqual([]);
});
