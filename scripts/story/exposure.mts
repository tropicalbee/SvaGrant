// Which of a person's details occur in a text, also when encoded or hashed.
import { createHash } from "node:crypto";

const months = (
  "January February March April May June July August September October " +
  "November December"
).split(" ");

function written(value: string): string[] {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) {
    const [, year, month, day] = date;
    const name = months[Number(month) - 1];
    return [
      value,
      `${Number(day)} ${name} ${year}`,
      `${name} ${Number(day)}, ${year}`,
      `${day}/${month}/${year}`,
      `${day}-${month}-${year}`,
    ];
  }
  // A time is the same time without its milliseconds or zone.
  return /^\d{4}-\d{2}-\d{2}T/.test(value)
    ? [value, value.slice(0, 19)]
    : [value];
}

function percent(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    return run;
  }
}

// The text as sent, unescaped, percent-decoded and, a few levels deep, every
// base64 run that decodes to text (tokens, JWT and SD-JWT parts).
function views(text: string, depth: number, seen: Set<string>): Set<string> {
  const unescaped = text
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/\\(["\\/])/g, "$1");
  const decoded = unescaped.replace(/(?:%[0-9a-fA-F]{2})+/g, percent);
  seen.add(text).add(unescaped).add(decoded).add(decoded.replace(/\+/g, " "));
  if (depth > 0)
    for (const [run] of decoded.matchAll(/[A-Za-z0-9+/_-]{8,}={0,2}/g)) {
      const inner = Buffer.from(run, "base64").toString("utf8");
      if (inner && !inner.includes("\uFFFD") && !seen.has(inner))
        views(inner, depth - 1, seen);
    }
  return seen;
}

function present(value: string, found: string[], lower: string[]): boolean {
  const hash = () => createHash("sha256").update(value);
  // Base64 keeps its case; everything else is compared without it.
  const exact = [
    Buffer.from(value).toString("base64").replace(/=+$/, ""),
    Buffer.from(value).toString("base64url"),
    hash().digest("base64").replace(/=+$/, ""),
    hash().digest("base64url"),
  ];
  if (found.some((view) => exact.some((needle) => view.includes(needle))))
    return true;
  const needles = [...written(value), hash().digest("hex")].map((needle) =>
    needle.toLowerCase(),
  );
  return needles.some((needle) => {
    // A bare number is not found inside a longer number or a UUID.
    if (/^\d+$/.test(needle)) {
      const alone = new RegExp(`(?<![a-z0-9])${needle}(?![a-z0-9])`);
      return lower.some((view) => alone.test(view));
    }
    return lower.some((view) => view.includes(needle));
  });
}

export function findDetails(
  bytes: string | Uint8Array,
  details: Record<string, string>,
): string[] {
  const text =
    typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
  const found = [...views(text, 3, new Set())];
  const lower = found.map((view) => view.toLowerCase());
  return Object.entries(details)
    .filter(([, value]) => value && present(value, found, lower))
    .map(([name]) => name);
}
