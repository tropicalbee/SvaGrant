import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeAll, expect, test, vi } from "vitest";

import { buildIssuerApp } from "../src/app.js";
import { loadProfiles, maskIdentityNumber } from "../src/profiles.js";

const apps: Awaited<ReturnType<typeof buildIssuerApp>>[] = [];
beforeAll(async () => {
  await mkdir(resolve("../../.scratch"), { recursive: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) await app.close();
});

test.each([
  ["valid checksum", "234567890124"],
  ["short", "23456789012"],
  ["long", "2345678901234"],
  ["leading zero", "034567890124"],
  ["leading one", "134567890124"],
  ["sandbox prefix", "999967890124"],
  ["non-digit", "23456789012X"],
])("ADR-023 refuses identity number: %s", async (_label, number) => {
  await refuseProfile((profile) => {
    profile.identity_number = number;
  });
});

async function refuseProfile(
  change: (profile: Record<string, unknown>) => void,
) {
  const directory = await mkdtemp(resolve("../../.scratch/MVP-0-profiles-"));
  const profiles = JSON.parse(
    await readFile(
      new URL("../../../fixtures/identities.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, Record<string, unknown>>;
  change(profiles.meera!);
  const path = join(directory, "profiles.json");
  await writeFile(path, JSON.stringify(profiles));
  vi.stubEnv("SVAGRANT_ISSUER_PROFILES_FILE", path);
  let startupError: unknown;
  try {
    apps.push(await buildIssuerApp({ keyDirectory: join(directory, "keys") }));
  } catch (error) {
    startupError = error;
  }
  expect(startupError).toBeInstanceOf(Error);
  expect((startupError as Error).message).toBe(
    "Invalid synthetic identity fixtures",
  );
}

test.each([
  ["PIN starting zero", "pincode", "012345"],
  ["short PIN", "pincode", "60002"],
  ["long PIN", "pincode", "6000201"],
  ["non-digit PIN", "pincode", "ABCDEF"],
  ["numeric PIN", "pincode", 600020],
  ["missing address component", "street", ""],
])("ADR-023 refuses address: %s", async (_label, field, value) => {
  await refuseProfile((profile) => {
    (profile.residential_address as Record<string, unknown>)[field] = value;
  });
});

test.each([
  ["bad gender", "gender", "female"],
  ["array gender", "gender", ["F"]],
  ["bad date format", "date_of_birth", "12/05/1964"],
  ["impossible date", "date_of_birth", "1964-02-30"],
  ["unparseable date", "date_of_birth", "1964-99-99"],
  ["missing name", "full_name", ""],
  ["state mismatch", "residency_region", "Wrong state"],
  ["unstructured address", "residential_address", "TEST_PRIVATE_ADDRESS"],
])("ADR-023 refuses profile: %s", async (_label, field, value) => {
  await refuseProfile((profile) => {
    profile[field] = value;
  });
});

// Independent check-digit generator: derive permutations and multiply D5 pairs.
function checkDigit(prefix: string): number {
  const firstPermutation = [1, 5, 7, 6, 2, 8, 3, 0, 9, 4];
  let checksum = 0;
  for (const [index, character] of [...prefix].reverse().entries()) {
    let digit = Number(character);
    for (let step = 0; step < (index + 1) % 8; step++)
      digit = firstPermutation[digit]!;
    const rotation =
      ((checksum % 5) + (checksum < 5 ? digit % 5 : -(digit % 5)) + 5) % 5;
    checksum =
      rotation + 5 * ((Math.floor(checksum / 5) + Math.floor(digit / 5)) % 2);
  }
  return checksum < 5 ? (5 - checksum) % 5 : checksum;
}

test("ADR-023 every demo and marker number fails an independent Verhoeff check digit", async () => {
  expect(checkDigit("236")).toBe(3);
  expect(checkDigit("23456789012")).toBe(4);
  for (const filename of ["identities.json", "identities.test.json"]) {
    const profiles = await loadProfiles(
      fileURLToPath(new URL(`../../../fixtures/${filename}`, import.meta.url)),
    );
    for (const profile of Object.values(profiles)) {
      expect(Number(profile.identity_number.at(-1))).not.toBe(
        checkDigit(profile.identity_number.slice(0, -1)),
      );
      expect(profile.residency_region).toBe(profile.residential_address.state);
    }
  }
});

test("ADR-023 masks all but the final four digits", () => {
  expect(maskIdentityNumber("234567890124")).toBe("XXXX XXXX 0124");
  expect(() => maskIdentityNumber("TEST_PRIVATE_NUMBER")).toThrow(
    "Invalid synthetic identity number",
  );
});

test("ADR-023 an empty profiles variable falls back to the default fixture", async () => {
  vi.stubEnv("SVAGRANT_ISSUER_PROFILES_FILE", "");
  const profiles = await loadProfiles();
  expect(Object.keys(profiles).sort()).toEqual(["meera", "tara"]);
});
