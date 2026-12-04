import { readFile } from "node:fs/promises";

export interface ResidentialAddress {
  care_of: string;
  house: string;
  street: string;
  locality: string;
  vtc: string;
  district: string;
  state: string;
  pincode: string;
}

export interface DemoProfile {
  identity_number: string;
  full_name: string;
  date_of_birth: string;
  residential_address: ResidentialAddress;
  gender: "M" | "F" | "T";
  residency_region: string;
}

// Verhoeff's decimal permutation and dihedral multiplication tables.
const permutation = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
const multiplication = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

function validChecksum(value: string): boolean {
  let checksum = 0;
  for (const [index, digit] of [...value].reverse().entries()) {
    checksum =
      multiplication[checksum]![permutation[index % 8]![Number(digit)]!]!;
  }
  return checksum === 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validProfile(value: unknown): value is DemoProfile {
  if (!record(value)) return false;
  const number = value.identity_number;
  const address = value.residential_address;
  if (
    typeof number !== "string" ||
    !/^[2-9]\d{11}$/.test(number) ||
    number.startsWith("9999") ||
    validChecksum(number) ||
    !nonempty(value.full_name) ||
    typeof value.gender !== "string" ||
    !["M", "F", "T"].includes(value.gender) ||
    typeof value.date_of_birth !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.date_of_birth) ||
    !record(address)
  )
    return false;
  const date = new Date(`${value.date_of_birth}T00:00:00Z`);
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value.date_of_birth
  )
    return false;
  for (const field of [
    "care_of",
    "house",
    "street",
    "locality",
    "vtc",
    "district",
    "state",
  ]) {
    if (!nonempty(address[field])) return false;
  }
  return (
    typeof address.pincode === "string" &&
    /^[1-9]\d{5}$/.test(address.pincode) &&
    value.residency_region === address.state
  );
}

export async function loadProfiles(
  path?: string,
): Promise<Record<string, DemoProfile>> {
  try {
    const profiles: unknown = JSON.parse(
      await readFile(
        path ??
          (process.env.SVAGRANT_ISSUER_PROFILES_FILE || undefined) ??
          new URL("../../../fixtures/identities.json", import.meta.url),
        "utf8",
      ),
    );
    if (
      !record(profiles) ||
      !profiles.meera ||
      !profiles.tara ||
      !Object.values(profiles).every(validProfile)
    )
      throw new Error();
    return profiles as Record<string, DemoProfile>;
  } catch {
    throw new Error("Invalid synthetic identity fixtures");
  }
}

export function maskIdentityNumber(value: string): string {
  if (!/^[2-9]\d{11}$/.test(value))
    throw new Error("Invalid synthetic identity number");
  return `XXXX XXXX ${value.slice(-4)}`;
}
