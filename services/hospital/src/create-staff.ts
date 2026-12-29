// The only way a staff account is made: an operator runs this and types the
// password on standard input. There is no route for it.
//   node dist/.../create-staff.js <staff name> < password-file
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import pg from "pg";

import { hashPassword } from "../../../packages/service-kit/src/passwords.js";
import { createPgRepository, type Repository } from "./repository.js";

export async function createStaff(
  repository: Pick<Repository, "createStaff">,
  name: string,
  password: string,
): Promise<void> {
  if (!/^[A-Za-z0-9._ -]{1,64}$/.test(name) || name !== name.trim())
    throw new Error("Staff name: 1 to 64 letters, digits, spaces, . _ -");
  if (password.length < 12 || password.length > 256)
    throw new Error("Password: 12 to 256 characters");
  if (!(await repository.createStaff(name, await hashPassword(password))))
    throw new Error("That staff name is taken");
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL_HOSPITAL;
  if (!connectionString) throw new Error("DATABASE_URL_HOSPITAL is required");
  const pool = new pg.Pool({ connectionString });
  try {
    const repository = createPgRepository(pool);
    await repository.migrate();
    const password = (await text(process.stdin)).replace(/\r?\n$/, "");
    await createStaff(repository, process.argv[2] ?? "", password);
    console.log("Staff account created");
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Failed");
    process.exitCode = 1;
  });
