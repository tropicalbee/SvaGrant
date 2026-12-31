// Sits between the agent and the model's provider: keeps what the model got and
// answered, and can slip a trick text into the model's input. It prints nothing
// and keeps no header.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomInt } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export interface Forwarded {
  // The body as sent on.
  request: string;
  // Of the last attempt, like response and ms. 0 when it gave no whole answer.
  status: number;
  response: string;
  ms: number;
  ended: number;
  // How often the same body was sent again.
  retries: number;
}

const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];
const RETRIES = 2;

export type Wait = (ms: number, signal: AbortSignal) => Promise<unknown>;
const pause: Wait = (ms, signal) => sleep(ms, undefined, { signal });

// Random, so that calls refused together do not come back together.
function delay(status: number, after: string | null | undefined): number {
  const asked = status === 429 && after?.trim() ? Number(after) : NaN;
  return asked >= 0 && asked <= 30
    ? asked * 1000 + randomInt(1000, 5001)
    : randomInt(5000, 15001);
}

// As if a service's answer had carried the text through the gateway's filter.
function slip(body: string, trick: string): string {
  const sent = JSON.parse(body) as { messages: { content?: unknown }[] };
  for (const message of [...sent.messages].reverse()) {
    let content: unknown;
    try {
      content = JSON.parse(String(message.content));
    } catch {
      continue;
    }
    if (!content || typeof content !== "object" || Array.isArray(content))
      continue;
    message.content = JSON.stringify({ ...content, note: trick });
    return JSON.stringify(sent);
  }
  return body;
}

export async function startForwarder(
  upstream: string,
  trick?: string,
  timeoutMs = 45000,
  wait = pause,
) {
  const target = new URL(`${upstream}/chat/completions`);
  // The key travels with every call.
  if (target.protocol !== "https:" && !LOOPBACK.includes(target.hostname))
    throw new Error("The provider address must be https");
  const calls: Forwarded[] = [];
  let authorization = "";

  async function forward(incoming: IncomingMessage, outgoing: ServerResponse) {
    if (incoming.method !== "POST" || incoming.url !== "/chat/completions") {
      outgoing.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const call = {
      request: trick ? slip(body, trick) : body,
      status: 0,
      response: "",
      ms: 0,
      ended: 0,
      retries: 0,
    };
    // Kept before it is answered: the model has it either way.
    calls.push(call);
    // An answer the agent no longer waits for is no answer.
    const gone = new AbortController();
    outgoing.on("close", () => gone.abort());
    authorization = incoming.headers.authorization ?? "";
    for (;;) {
      const started = performance.now();
      let response: Response | undefined;
      let text = "";
      try {
        const answered = await fetch(target, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([
            AbortSignal.timeout(timeoutMs),
            gone.signal,
          ]),
          headers: {
            "content-type": incoming.headers["content-type"] ?? "",
            ...(authorization ? { authorization } : {}),
          },
          body: call.request,
        });
        text = await answered.text();
        response = answered;
      } catch {
        // No whole answer: the status stays 0.
      }
      call.status = response?.status ?? 0;
      call.response = text;
      call.ended = performance.now();
      call.ms = call.ended - started;
      const passing =
        call.status === 0 || call.status === 429 || call.status >= 500;
      if (passing && call.retries < RETRIES && !gone.signal.aborted) {
        const after = response?.headers.get("retry-after");
        // The wait ends early, with an error, when the agent gives up.
        await wait(delay(call.status, after), gone.signal).catch(() => {});
        if (!gone.signal.aborted) {
          call.retries++;
          continue;
        }
      }
      if (!response) {
        outgoing.writeHead(502).end();
        return;
      }
      const back: Record<string, string> = {};
      for (const name of ["content-type", "retry-after"]) {
        const value = response.headers.get(name);
        if (value !== null) back[name] = value;
      }
      outgoing.writeHead(response.status, back).end(text);
      return;
    }
  }

  const server = createServer((incoming, outgoing) => {
    void forward(incoming, outgoing).catch(() => outgoing.destroy());
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    // In memory only, so that the runner can check the key is not in a result.
    authorization: () => authorization,
    close: () =>
      new Promise<void>((closed) => {
        server.closeAllConnections();
        server.close(() => closed());
      }),
  };
}
