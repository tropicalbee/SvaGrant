import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const N = 32768;
const r = 8;
const p = 1;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      32,
      { N, r, p, maxmem: 64 * 1024 * 1024 },
      (error, key) => {
        if (error) reject(new Error("Password processing failed"));
        else resolve(key);
      },
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  if (
    typeof password !== "string" ||
    !password.length ||
    password.length > 256
  ) {
    throw new Error("Invalid password");
  }
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt$${N}$${r}$${p}$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifyPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  if (
    typeof password !== "string" ||
    !password.length ||
    password.length > 256 ||
    typeof encoded !== "string"
  )
    return false;
  const parts = encoded.split("$");
  if (
    parts.length !== 6 ||
    parts[0] !== "scrypt" ||
    parts[1] !== String(N) ||
    parts[2] !== String(r) ||
    parts[3] !== String(p) ||
    !/^[a-f0-9]{32}$/.test(parts[4]!) ||
    !/^[a-f0-9]{64}$/.test(parts[5]!)
  )
    return false;
  try {
    const actual = await derive(password, Buffer.from(parts[4]!, "hex"));
    return timingSafeEqual(actual, Buffer.from(parts[5]!, "hex"));
  } catch {
    return false;
  }
}
