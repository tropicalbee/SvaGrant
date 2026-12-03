import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { exportJWK, generateKeyPair, importJWK, type JWK } from "jose";

async function readStoredKey(keyPath: string): Promise<JWK> {
  for (let attempt = 0; ; attempt += 1) {
    const serialized = await readFile(keyPath, "utf8");
    try {
      return JSON.parse(serialized) as JWK;
    } catch {
      if (attempt >= 19) throw new Error("Invalid issuer development key");
      await setTimeout(25);
    }
  }
}

export async function loadIssuerKey(keyDirectory: string): Promise<JWK> {
  await mkdir(keyDirectory, { recursive: true, mode: 0o700 });
  const keyPath = join(keyDirectory, "issuer-dev.private.jwk.json");
  let key: JWK;
  try {
    key = await readStoredKey(keyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const { privateKey } = await generateKeyPair("ES256", {
      extractable: true,
    });
    const privateJwk: JWK = {
      ...(await exportJWK(privateKey)),
      kid: `dev-${randomUUID()}`,
      alg: "ES256",
      use: "sig",
    };
    try {
      await writeFile(keyPath, JSON.stringify(privateJwk), {
        flag: "wx",
        mode: 0o600,
      });
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new Error("Cannot persist issuer development key", {
          cause: writeError,
        });
      }
      await setTimeout(25);
    }
    key = await readStoredKey(keyPath);
  }

  try {
    if (
      key.kty !== "EC" ||
      key.crv !== "P-256" ||
      key.alg !== "ES256" ||
      key.use !== "sig" ||
      typeof key.kid !== "string" ||
      !key.kid.startsWith("dev-") ||
      typeof key.d !== "string" ||
      typeof key.x !== "string" ||
      typeof key.y !== "string"
    ) {
      throw new Error("Invalid issuer key");
    }
    await importJWK(key, "ES256");
    return key;
  } catch {
    throw new Error("Invalid issuer development key");
  }
}
