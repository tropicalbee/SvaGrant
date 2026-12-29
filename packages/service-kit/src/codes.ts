import { randomInt } from "node:crypto";

// No 0, 1, I, L, O or U: a person reads these codes aloud at a desk.
export const codeAlphabet = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

export const shortCode = (): string =>
  Array.from(
    { length: 4 },
    () => codeAlphabet[randomInt(codeAlphabet.length)],
  ).join("");
