import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { exportJWK, generateKeyPair } from "jose";

// Development only: writes a new ES256 assertion key (mode 0600, never overwrites)
// and prints its public JWK for SVAGRANT_WALLET_AUTH_PUBLIC_JWK in the gateway.
const target = resolve(process.argv[2] ?? ".keys/wallet-auth.private.jwk.json");
const { privateKey } = await generateKeyPair("ES256", { extractable: true });
const privateJwk = {
  ...(await exportJWK(privateKey)),
  kid: `dev-wallet-auth-${randomUUID()}`,
  alg: "ES256",
  use: "sig",
};
await mkdir(dirname(target), { recursive: true, mode: 0o700 });
await writeFile(target, JSON.stringify(privateJwk), {
  flag: "wx",
  mode: 0o600,
});
const publicJwk = {
  kty: privateJwk.kty,
  crv: privateJwk.crv,
  x: privateJwk.x,
  y: privateJwk.y,
  kid: privateJwk.kid,
  alg: privateJwk.alg,
  use: privateJwk.use,
};
console.log(JSON.stringify(publicJwk, null, 2));
