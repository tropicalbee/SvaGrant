import { createHash, randomBytes } from "node:crypto";

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class SingleUseStore<T extends { holderRef: string }> {
  private readonly rows = new Map<string, { value: T; expiresAt: number }>();

  put(value: T, now: Date): string | undefined {
    // One live entry per holder, so one person cannot fill the shared cap; practice copies share profiles.
    for (const [key, row] of this.rows)
      if (
        row.expiresAt <= now.getTime() ||
        row.value.holderRef === value.holderRef
      )
        this.rows.delete(key);
    if (this.rows.size >= 1024) return undefined;
    let token = randomBytes(32).toString("base64url");
    while (this.rows.has(sha256(token)))
      token = randomBytes(32).toString("base64url");
    this.rows.set(sha256(token), {
      value,
      expiresAt: now.getTime() + 300000,
    });
    return token;
  }

  take(token: string, now: Date): T | undefined {
    const key = sha256(token);
    const row = this.rows.get(key);
    this.rows.delete(key);
    return row && row.expiresAt > now.getTime() ? row.value : undefined;
  }
}
