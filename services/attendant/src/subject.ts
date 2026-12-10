import { createHmac } from "node:crypto";

import { calculateJwkThumbprint, type JWK } from "jose";

// A stable, opaque per-service identifier for one holder key. The HMAC key is
// the attendant's own, so the same person gets a different value at each service.
export async function deriveSubjectRef(
  holder: JWK,
  key: Buffer,
): Promise<string> {
  const thumbprint = await calculateJwkThumbprint(
    { kty: holder.kty, crv: holder.crv, x: holder.x, y: holder.y },
    "sha256",
  );
  const bytes = Buffer.from(
    createHmac("sha256", key).update(thumbprint).digest().subarray(0, 16),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
