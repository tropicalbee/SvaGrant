import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export type LimitClass =
  | "read"
  | "write"
  // A page asking about a running agent, about once a second.
  | "poll"
  | "sign-in"
  // Apart from sign-in: one sign-in in the page uses both routes.
  | "reauth"
  // The wallet password: a reload signs a practice copy in again, and the
  // login backoff still slows guessing.
  | "session"
  | "guest";

declare module "fastify" {
  interface FastifyContextConfig {
    // false: the route needs a service token, so no limit by address.
    rateLimit?: LimitClass | false;
  }
}

const minute = 60_000;
export const limits: Record<LimitClass, { max: number; windowMs: number }> = {
  read: { max: 60, windowMs: minute },
  write: { max: 20, windowMs: minute },
  poll: { max: 180, windowMs: minute },
  "sign-in": { max: 5, windowMs: minute },
  reauth: { max: 10, windowMs: minute },
  session: { max: 10, windowMs: minute },
  guest: { max: 10, windowMs: 60 * minute },
};

// Fixed windows in memory. take() answers 0, or the seconds to wait.
export function createCounter(
  max: number,
  windowMs: number,
  capacity = 10_000,
) {
  const rows = new Map<string, { count: number; resetsAt: number }>();
  return {
    size: () => rows.size,
    take(key: string, now: Date): number {
      const at = now.getTime();
      let row = rows.get(key);
      if (!row || row.resetsAt <= at) {
        rows.delete(key);
        if (rows.size >= capacity) {
          for (const [old, value] of rows)
            if (value.resetsAt <= at) rows.delete(old);
          // shortcut: the oldest counter is forgotten when the store is full;
          // use a shared store once more than one process serves traffic.
          if (rows.size >= capacity) rows.delete(rows.keys().next().value!);
        }
        row = { count: 0, resetsAt: at + windowMs };
        rows.set(key, row);
      }
      if (row.count >= max) return Math.ceil((row.resetsAt - at) / 1000);
      row.count += 1;
      return 0;
    },
  };
}

// Call before the routes are declared. Every route is limited unless its
// config says otherwise: GET as a read, anything else as a write.
export function limitRequests(
  app: FastifyInstance,
  options: {
    now: () => Date;
    refuse: (reply: FastifyReply, request: FastifyRequest) => unknown;
  },
): void {
  const counters = Object.fromEntries(
    Object.entries(limits).map(([name, { max, windowMs }]) => [
      name,
      createCounter(max, windowMs),
    ]),
  ) as Record<LimitClass, ReturnType<typeof createCounter>>;
  app.addHook("onRequest", (request, reply, done) => {
    const set = request.routeOptions.config?.rateLimit;
    if (set === false || request.routeOptions.url === "/healthz") return done();
    const kind =
      set ??
      (request.method === "GET" || request.method === "HEAD"
        ? "read"
        : "write");
    const wait = counters[kind].take(request.ip, options.now());
    if (!wait) return done();
    reply.header("Retry-After", String(wait));
    options.refuse(reply, request);
  });
}

export function limitSettings(env: NodeJS.ProcessEnv): {
  rateLimit: boolean;
  trustedProxy?: string;
} {
  const trustedProxy = env.SVAGRANT_TRUSTED_PROXY?.trim();
  return {
    rateLimit: env.SVAGRANT_RATE_LIMITS !== "off",
    ...(trustedProxy ? { trustedProxy } : {}),
  };
}
