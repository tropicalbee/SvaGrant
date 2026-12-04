import { hashPassword } from "./passwords.js";
import type { Repository } from "./repository.js";

export async function seedAccount(
  repository: Repository,
  profileId: string,
  password: string,
) {
  if (profileId !== "meera" && profileId !== "tara")
    throw new Error("Unsupported demo profile");
  const account = await repository.createAccount(
    profileId,
    await hashPassword(password),
  );
  if (!account) throw new Error("Demo account already exists");
  return account;
}
