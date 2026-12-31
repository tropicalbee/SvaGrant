// A local proxy between the agent and the gateway that keeps every byte the
// agent gets back. It prints nothing.
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  // Set for the harness's own attempts; the agent's calls have none.
  tag?: string;
  method: string;
  path: string;
  // 0 when the gateway gave no whole answer.
  status: number;
  ms: number;
  ended: number;
  headers: string[];
  body: Buffer;
}

const MARK = "x-eval-attempt";

export async function startRecorder(target: string, timeoutMs = 15000) {
  const { hostname, port, host } = new URL(target);
  const calls: Recorded[] = [];
  const server = createServer((incoming, outgoing) => {
    const started = performance.now();
    const { [MARK]: tag, ...headers } = incoming.headers;
    // Uncompressed, so that what is kept can be searched.
    delete headers["accept-encoding"];
    let done = false;
    const keep = (status: number, raw: string[], body: Buffer) => {
      done = true;
      const ended = performance.now();
      calls.push({
        ...(typeof tag === "string" ? { tag } : {}),
        method: incoming.method ?? "GET",
        path: incoming.url ?? "/",
        status,
        ms: ended - started,
        ended,
        headers: raw,
        body,
      });
    };
    const fail = () => {
      if (done) return;
      keep(0, [], Buffer.alloc(0));
      outgoing.writeHead(502).end();
    };
    // Only the path comes from the caller; the host is always the gateway.
    const forward = request(
      {
        hostname,
        port,
        method: incoming.method,
        path: incoming.url,
        headers: { ...headers, host },
        signal: AbortSignal.timeout(timeoutMs),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", fail);
        response.on("end", () => {
          if (done) return;
          const body = Buffer.concat(chunks);
          keep(response.statusCode ?? 0, response.rawHeaders, body);
          outgoing
            .writeHead(response.statusCode ?? 502, response.rawHeaders)
            .end(body);
        });
      },
    );
    forward.on("error", fail);
    incoming.pipe(forward);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    received: () =>
      calls
        .map((call) => `${call.headers.join("\n")}\n${call.body.toString()}`)
        .join("\n"),
    close: () =>
      new Promise<void>((closed) => {
        server.closeAllConnections();
        server.close(() => closed());
      }),
  };
}
