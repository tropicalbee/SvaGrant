// Every request of the live demo goes through here. Errors carry a code only:
// no response text ever reaches the page.

export type Service =
  | "gateway"
  | "wallet"
  | "hospital"
  | "attendant"
  | "runner"
  | "agent"
  | "issuer";

export class LiveError extends Error {
  readonly code: string;
  /** Seconds the server asked us to wait before asking again. */
  retryAfter?: number;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export const codeOf = (error: unknown): string =>
  error instanceof LiveError ? error.code : "UNEXPECTED";

const SAFE_CODE = /^[A-Z][A-Z_]{2,39}$/;

// wallet-auth and the gateway use {error: {code}} or {error: "CODE"}.
function refusal(status: number, body: unknown): string {
  const error = (body as { error?: unknown } | null)?.error;
  const code =
    typeof error === "string" ? error : (error as { code?: unknown })?.code;
  if (typeof code === "string" && SAFE_CODE.test(code)) return code;
  return status >= 500 ? "CONNECTION_LOST" : "REFUSED";
}

export function text(body: unknown, key: string): string {
  const value = (body as Record<string, unknown> | null)?.[key];
  if (typeof value !== "string" || !value)
    throw new LiveError("INVALID_RESPONSE");
  return value;
}

export function list(body: unknown, key: string): unknown[] {
  const value = (body as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(value)) throw new LiveError("INVALID_RESPONSE");
  return value;
}

export interface Options {
  body?: unknown;
  method?: "DELETE";
  headers?: Record<string, string>;
  expect?: number;
  keepalive?: boolean;
  timeoutMs?: number;
}

export function createHttp(fetchImpl: typeof fetch, origin: string) {
  let failure: string | undefined;

  // Also handed to wallet-core, so its calls follow the same rules.
  const guarded: typeof fetch = async (input, init) => {
    // The gateway's session cookie goes to the gateway only.
    const url = input instanceof Request ? "" : String(input);
    const credentials = url.startsWith(`${origin}/svc/gateway/`)
      ? "same-origin"
      : "omit";
    let response: Response;
    try {
      response = await fetchImpl(input, {
        signal: AbortSignal.timeout(10000),
        ...init,
        credentials,
        cache: "no-store",
      });
    } catch {
      failure = "CONNECTION_LOST";
      throw new LiveError(failure);
    }
    if (!response.ok)
      failure = refusal(
        response.status,
        await response
          .clone()
          .json()
          .catch(() => null),
      );
    return response;
  };

  async function send(
    service: Service,
    path: string,
    options: Options = {},
  ): Promise<Record<string, unknown>> {
    const { body, headers = {}, expect = 200, keepalive } = options;
    const response = await guarded(`${origin}/svc/${service}${path}`, {
      method: options.method ?? (body === undefined ? "GET" : "POST"),
      redirect: "error",
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(keepalive ? { keepalive } : {}),
      ...(options.timeoutMs
        ? { signal: AbortSignal.timeout(options.timeoutMs) }
        : {}),
    });
    let value: unknown;
    try {
      const raw = await response.text();
      value = raw ? JSON.parse(raw) : {};
    } catch {
      value = null;
    }
    if (response.status !== expect) {
      const error = new LiveError(
        response.ok ? "INVALID_RESPONSE" : refusal(response.status, value),
      );
      const wait = Number(response.headers.get("retry-after"));
      if (wait > 0) error.retryAfter = wait;
      throw error;
    }
    if (!value || typeof value !== "object")
      throw new LiveError("INVALID_RESPONSE");
    return value as Record<string, unknown>;
  }

  // wallet-core hides the reason: report what its last refused request said.
  async function viaWallet<T>(
    fallback: string,
    work: () => Promise<T>,
  ): Promise<T> {
    failure = undefined;
    try {
      return await work();
    } catch {
      throw new LiveError(failure ?? fallback);
    }
  }

  return { send, guarded, viaWallet };
}
