import { setTimeout as sleep } from "node:timers/promises";

// Waits before the second and third attempt.
const retryDelaysMs = [250, 1000];

async function conflicted(response: Response): Promise<boolean> {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: unknown };
  } | null;
  return body?.error?.code === "CONFLICT";
}

// shortcut: a gateway that stays down longer than the retries still ends the
// booking; store undelivered receipts when that matters.
export async function deliverReceipt(
  token: string,
  config: { gatewayReceiptUrl: string; serviceToken: string },
  fetchImpl: typeof fetch,
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetchImpl(config.gatewayReceiptUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${config.serviceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ receipt: token }),
        signal: AbortSignal.timeout(10000),
      });
      // The gateway accepts a receipt once, so CONFLICT on a later attempt
      // means an earlier one arrived and only its answer was lost.
      if (attempt > 0 && response.status === 409)
        return await conflicted(response);
      await response.body?.cancel();
      if (response.status < 500) return response.ok && !response.redirected;
    } catch {
      // A network error or timeout is retried like a 5xx answer.
    }
    const delay = retryDelaysMs[attempt];
    if (delay === undefined) return false;
    await sleep(delay);
  }
}
