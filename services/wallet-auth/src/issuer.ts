import { createHmac } from "node:crypto";

import type { IssuerConfig } from "./config.js";

export function createIssuerClient(config: IssuerConfig) {
  return {
    async offer(
      accountId: string,
      profileId: string,
      expired = false,
    ): Promise<{ pre_authorized_code: string; expires_in: number }> {
      try {
        const response = await (config.fetch ?? fetch)(
          new URL("/offers", config.url),
          {
            method: "POST",
            redirect: "error",
            headers: {
              authorization: `Bearer ${config.offerSecret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              profile_id: profileId,
              // Lets the issuer count by account without learning which one.
              holder_ref: createHmac("sha256", config.offerSecret)
                .update(`offer-holder:${accountId}`)
                .digest("hex"),
              ...(expired ? { expired } : {}),
            }),
            signal: AbortSignal.timeout(10000),
          },
        );
        const length = Number(response.headers.get("content-length") ?? "0");
        if (response.status !== 201 || response.redirected || length > 4096) {
          await response.body?.cancel();
          throw new Error("Issuer unavailable");
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error("Issuer unavailable");
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 4096) {
              await reader.cancel();
              throw new Error("Issuer unavailable");
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        const body: unknown = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        );
        if (
          !body ||
          typeof body !== "object" ||
          !("pre_authorized_code" in body) ||
          typeof body.pre_authorized_code !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(body.pre_authorized_code) ||
          !("expires_in" in body) ||
          body.expires_in !== 300
        )
          throw new Error("Issuer unavailable");
        return {
          pre_authorized_code: body.pre_authorized_code,
          expires_in: body.expires_in,
        };
      } catch {
        throw new Error("Issuer unavailable");
      }
    },
  };
}
