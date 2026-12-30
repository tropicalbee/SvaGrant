// Fails on a colour or a font size that is not a token of src/index.css
// (docs/DESIGN.md). Usage: node apps/web/scripts/check-design.mjs
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const paint =
  "(?:text|bg|border(?:-[trblxyse])?|ring(?:-offset)?|outline|fill|stroke|shadow|decoration|from|via|to|divide|accent|caret|placeholder)";
const palette =
  "(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe)";
const named =
  "(?:white|black|red|green|blue|gray|grey|orange|yellow|purple|pink|silver|navy|teal|maroon|olive|lime|aqua|fuchsia)";

const rules = {
  colour: [
    /(?<![\w&/])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/,
    /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/,
    new RegExp(`\\b${paint}-(?:${palette}-\\d{2,3}|white|black)\\b`),
    new RegExp(
      `(?:\\b(?:color|background|fill|stroke|border|outline)|Color)\\s*[:=]\\s*\\{?["']?${named}\\b`,
    ),
    // Opacity tricks make a colour that no token names.
    new RegExp(`\\b${paint}-[a-z][a-z-]*/(?:\\d|\\[)`),
    /\bopacity-(?!(?:0|100)\b)[\d[]/,
    /(?:\bopacity|Opacity|-opacity)\s*[:=]\s*[{["']*\s*0?\.\d/,
  ],
  "font size": [
    /\btext-(?:xs|sm|base|lg|xl|\dxl)(?![\w-])/,
    /\btext-(?:\[(?!var\(|color:)|\(length:)/,
    /\bfontSize\b|\bfont-size\s*[:=]/,
    /\bfont\s*:[^;]*\d(?:px|rem|em|pt)\b/,
  ],
};

export function scan(file, text) {
  // Only the token block of index.css may name a colour or a size.
  const tokens = path.basename(file) === "index.css";
  let inside = false;
  const found = [];
  text.split("\n").forEach((line, i) => {
    if (tokens && line.includes("tokens:start")) inside = true;
    if (tokens && line.includes("tokens:end")) inside = false;
    if (inside) return;
    for (const [kind, patterns] of Object.entries(rules)) {
      for (const pattern of patterns) {
        const match = line.match(pattern);
        if (match) found.push(`${file}:${i + 1}: ${kind}: ${match[0]}`);
      }
    }
  });
  return found;
}

export function scanTree(dir) {
  return readdirSync(dir, { recursive: true })
    .filter((name) => /\.(tsx?|jsx?|css|svg|html)$/.test(name))
    .sort()
    .flatMap((name) => {
      const file = path.join(dir, name);
      return scan(file, readFileSync(file, "utf8"));
    });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const found = scanTree(fileURLToPath(new URL("../src", import.meta.url)));
  for (const line of found) console.error(line);
  if (found.length) process.exitCode = 1;
  else console.log("design check: src uses only the tokens");
}
