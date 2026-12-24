import { createHttp } from "./http";

export type Mode = "live" | "scripted";

// Live only when the agent bridge and the gateway both answer as healthy.
export async function detectMode(
  fetchImpl: typeof fetch,
  origin: string,
): Promise<Mode> {
  const http = createHttp(fetchImpl, origin);
  try {
    const answers = await Promise.all(
      (["agent", "gateway"] as const).map((service) =>
        http.send(service, "/healthz", { timeoutMs: 3000 }),
      ),
    );
    return answers.every((answer) => answer.status === "ok")
      ? "live"
      : "scripted";
  } catch {
    return "scripted";
  }
}
