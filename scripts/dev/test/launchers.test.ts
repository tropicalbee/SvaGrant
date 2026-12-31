import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { dirname, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";

import { childEnvironment } from "../environment.mts";
import { setup } from "../setup.mts";

// Only the process edges are replaced (database, listening, app factories), so
// each launcher's own settings and fetch wiring run for real.
const built = vi.hoisted(() => ({
  options: [] as Record<string, unknown>[],
  routes: [] as string[],
  listens: [] as unknown[],
  pools: [] as EventEmitter[],
  app: (options: Record<string, unknown>) => {
    built.options.push(options);
    return {
      get: (path: string) => {
        built.routes.push(path);
      },
      addHook: () => undefined,
      listen: (address: unknown) => {
        built.listens.push(address);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    };
  },
}));
const store = () => ({ migrate: () => Promise.resolve() });
vi.mock("pg", async () => {
  const { EventEmitter } = await import("node:events");
  class Pool extends EventEmitter {
    constructor() {
      super();
      built.pools.push(this);
    }
  }
  return { default: { Pool } };
});
vi.mock("../../../packages/challenge-store/src/index.js", () => ({
  createChallengeStore: store,
}));
vi.mock("../../../services/hospital/src/repository.js", () => ({
  createPgRepository: store,
}));
vi.mock("../../../services/attendant/src/index.js", () => ({
  createPgRepository: store,
}));
vi.mock("../../../services/hospital/src/app.js", () => ({
  buildHospitalApp: built.app,
}));
vi.mock("../../../services/attendant/src/app.js", () => ({
  buildAttendantApp: built.app,
}));
vi.mock("../../../services/synthetic-issuer/src/app.js", () => ({
  buildIssuerApp: (options: Record<string, unknown>) =>
    Promise.resolve(built.app(options)),
}));

const publicList = {
  "https://issuer.synthetic.test":
    "https://issuer.synthetic.test/status-lists/1",
};
const services = [
  "issuer",
  "gateway",
  "wallet-auth",
  "hospital",
  "attendant",
  "gateway-seed",
] as const;
let env: Record<string, string>;

beforeAll(async () => {
  env = await setup(
    resolve(".scratch", `LIVE1-launchers-${randomUUID()}`),
    () => undefined,
  );
}, 60000);
beforeEach(() => {
  vi.resetModules();
  built.options.length = 0;
  built.routes.length = 0;
  built.listens.length = 0;
  built.pools.length = 0;
  vi.stubEnv("SVAGRANT_BIND_HOST", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function useChildEnvironment(service: (typeof services)[number]) {
  for (const [name, value] of Object.entries(childEnvironment(service, env)))
    vi.stubEnv(name, value);
}

test("LIVE1-01 status settings reach only the services that use them", () => {
  const reach = (name: string) =>
    services.filter((service) => name in childEnvironment(service, env));
  expect(reach("SVAGRANT_HOSPITAL_STATUS_LISTS")).toEqual(["hospital"]);
  expect(reach("SVAGRANT_ATTENDANT_STATUS_LISTS")).toEqual(["attendant"]);
  expect(reach("SVAGRANT_ISSUER_STATUS_FILE")).toEqual(["issuer"]);
  expect(reach("SVAGRANT_ISSUER_URL")).toEqual([
    "issuer",
    "wallet-auth",
    "hospital",
    "attendant",
  ]);
});

test("LIVE1-01 setup writes the public list address and a status file beside the new keys", () => {
  expect(JSON.parse(env.SVAGRANT_HOSPITAL_STATUS_LISTS!)).toEqual(publicList);
  expect(JSON.parse(env.SVAGRANT_ATTENDANT_STATUS_LISTS!)).toEqual(publicList);
  expect(dirname(env.SVAGRANT_ISSUER_STATUS_FILE!)).toBe(
    dirname(env.SVAGRANT_ISSUER_KEY_DIRECTORY!),
  );
});

test.each(["hospital", "attendant"] as const)(
  "LIVE1-05 the %s launcher passes the status list and the local fetch to its app",
  async (service) => {
    useChildEnvironment(service);
    const base = vi.fn<typeof fetch>(() => Promise.resolve(new Response()));
    vi.stubGlobal("fetch", base);
    await import(`../${service}.mts`);
    const [options] = built.options;
    expect(options).toMatchObject({
      config: { statusListUrls: publicList },
    });
    await (options!.fetchImpl as typeof fetch)(
      "https://issuer.synthetic.test/status-lists/1",
    );
    expect(base.mock.calls[0]?.[0]).toBe(
      "http://issuer.svagrant.localhost:3001/status-lists/1",
    );
  },
);

test.each(["hospital", "attendant"] as const)(
  "LIVE1-05 the %s launcher stops at startup on a non-local issuer address",
  async (service) => {
    useChildEnvironment(service);
    vi.stubEnv("SVAGRANT_ISSUER_URL", "http://issuer.example.com:3001");
    await expect(import(`../${service}.mts`)).rejects.toThrow(
      "Invalid issuer address for the status list",
    );
    expect(built.options).toEqual([]);
  },
);

const listening = [
  ["issuer", "ISSUER", 3001],
  ["hospital", "HOSPITAL", 3003],
  ["attendant", "ATTENDANT", 3004],
] as const;

test.each(listening)(
  "H2-START the %s launcher listens on localhost and the port of its dev address",
  async (service, name, devPort) => {
    useChildEnvironment(service);
    await import(`../${service}.mts`);
    expect(built.listens).toEqual([{ host: "localhost", port: devPort }]);

    // A port unlike the default shows the address is really read.
    vi.resetModules();
    built.listens.length = 0;
    vi.stubEnv(`SVAGRANT_${name}_PORT`, "");
    vi.stubEnv(`SVAGRANT_${name}_URL`, "http://a.svagrant.localhost:4100");
    await import(`../${service}.mts`);
    expect(built.listens).toEqual([{ host: "localhost", port: 4100 }]);
  },
);

test.each(listening)(
  "H2-START the %s launcher takes the bind host and port settings",
  async (service, name) => {
    useChildEnvironment(service);
    vi.stubEnv("SVAGRANT_BIND_HOST", "0.0.0.0");
    vi.stubEnv(`SVAGRANT_${name}_PORT`, "4200");
    await import(`../${service}.mts`);
    expect(built.listens).toEqual([{ host: "0.0.0.0", port: 4200 }]);
  },
);

test.each(listening)(
  "H2-START the %s launcher names a bad port setting and does not listen",
  async (service, name) => {
    useChildEnvironment(service);
    vi.stubEnv(`SVAGRANT_${name}_PORT`, "3003x");
    await expect(import(`../${service}.mts`)).rejects.toThrow(
      new RegExp(`^Invalid setting SVAGRANT_${name}_PORT$`),
    );
    expect(built.listens).toEqual([]);
  },
);

test.each(["hospital", "attendant"] as const)(
  "H2-START the %s server registers /healthz",
  async (service) => {
    useChildEnvironment(service);
    await import(`../${service}.mts`);
    expect(built.routes).toEqual(["/healthz"]);
  },
);

test.each(["hospital", "attendant"] as const)(
  "the %s server survives a lost database connection",
  async (service) => {
    useChildEnvironment(service);
    await import(`../${service}.mts`);
    expect(built.pools).toHaveLength(1);
    expect(built.pools[0]?.listenerCount("error")).toBe(1);
  },
);

test("LIVE1-05 the issuer launcher keeps status entries in the configured file", async () => {
  useChildEnvironment("issuer");
  await import("../issuer.mts");
  expect(built.options[0]?.statusFile).toBe(env.SVAGRANT_ISSUER_STATUS_FILE);
});
