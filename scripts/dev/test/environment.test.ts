import { expect, test, vi } from "vitest";
import { childEnvironment } from "../environment.mts";
import { serviceDefinitions } from "../up.mts";
import { seedGateway } from "../seed.mts";

const source = {
  PATH: "runtime-path",
  SystemRoot: "runtime-root",
  TEMP: "runtime-temp",
  TMP: "runtime-tmp",
  DATABASE_URL_GATEWAY: "TEST_PRIVATE_gateway",
  DATABASE_URL_WALLET_AUTH: "TEST_PRIVATE_wallet",
  DATABASE_URL_HOSPITAL: "hospital-db",
  SVAGRANT_AGENT_TOKEN: "TEST_PRIVATE_agent",
  SVAGRANT_MEERA_PASSWORD: "TEST_PRIVATE_password",
  SVAGRANT_ISSUER_KEY_DIRECTORY: "issuer-key",
  SVAGRANT_ISSUER_PROFILES_FILE: "issuer-profile",
  SVAGRANT_ISSUER_URL: "issuer-url",
  SVAGRANT_ISSUER_OFFER_SECRET: "TEST_PRIVATE_issuer_offer_secret",
  SVAGRANT_WALLET_SOURCE_KEY: "TEST_PRIVATE_wallet_source_key_83F1",
  SVAGRANT_HOSPITAL_URL: "hospital-url",
  SVAGRANT_HOSPITAL_SERVICE_TOKEN: "hospital-token",
  SVAGRANT_WALLET_SERVICE_TOKEN: "TEST_PRIVATE_wallet_token",
  SVAGRANT_GATEWAY_SIGNING_JWK_FILE: "TEST_PRIVATE_gateway_key",
  NODE_OPTIONS: "TEST_PRIVATE_runtime_override",
};

test("ISS-AUTH-31_PRIV-01_offer_secret_reaches_only_issuer_and_wallet_auth", () => {
  for (const service of [
    "issuer",
    "wallet-auth",
    "gateway",
    "hospital",
    "attendant",
    "gateway-seed",
  ] as const) {
    const env = childEnvironment(service, source);
    if (service === "issuer" || service === "wallet-auth") {
      expect(env.SVAGRANT_ISSUER_OFFER_SECRET).toBe(
        source.SVAGRANT_ISSUER_OFFER_SECRET,
      );
      expect(env.SVAGRANT_ISSUER_URL).toBe(source.SVAGRANT_ISSUER_URL);
    } else expect(env).not.toHaveProperty("SVAGRANT_ISSUER_OFFER_SECRET");
  }
});

test("WAL-HMAC-04 PRIV-01 source key reaches only wallet-auth", () => {
  for (const service of [
    "issuer",
    "wallet-auth",
    "gateway",
    "hospital",
    "attendant",
    "gateway-seed",
  ] as const) {
    const env = childEnvironment(service, source);
    if (service === "wallet-auth")
      expect(env.SVAGRANT_WALLET_SOURCE_KEY).toBe(
        source.SVAGRANT_WALLET_SOURCE_KEY,
      );
    else expect(env).not.toHaveProperty("SVAGRANT_WALLET_SOURCE_KEY");
  }
});

test.each(["hospital", "issuer"] as const)(
  "PRIV-01 %s child receives only its own configuration",
  (service) => {
    const env = childEnvironment(service, source);
    for (const name of [
      "DATABASE_URL_GATEWAY",
      "DATABASE_URL_WALLET_AUTH",
      "SVAGRANT_AGENT_TOKEN",
      "SVAGRANT_MEERA_PASSWORD",
      "SVAGRANT_WALLET_SERVICE_TOKEN",
      "SVAGRANT_GATEWAY_SIGNING_JWK_FILE",
      "NODE_OPTIONS",
    ])
      expect(name in env).toBe(false);
    expect(env.PATH).toBe("runtime-path");
    expect(env.SystemRoot).toBe("runtime-root");
    if (service === "hospital") {
      expect(env.DATABASE_URL_HOSPITAL).toBe("hospital-db");
      expect(env.SVAGRANT_HOSPITAL_SERVICE_TOKEN).toBe("hospital-token");
      expect("SVAGRANT_ISSUER_KEY_DIRECTORY" in env).toBe(false);
    } else {
      expect(env.SVAGRANT_ISSUER_KEY_DIRECTORY).toBe("issuer-key");
      expect("DATABASE_URL_HOSPITAL" in env).toBe(false);
    }
  },
);

test("PRIV-01 gateway seed child receives only gateway database configuration", () => {
  expect(childEnvironment("gateway-seed", source)).toEqual({
    PATH: "runtime-path",
    SystemRoot: "runtime-root",
    TEMP: "runtime-temp",
    TMP: "runtime-tmp",
    DATABASE_URL_GATEWAY: "TEST_PRIVATE_gateway",
  });
});

test("PRIV-01 real service spawn definitions carry filtered environments", () => {
  const env = { ...source, SVAGRANT_GATEWAY_URL: "http://localhost:3000" };
  const definitions = serviceDefinitions(process.cwd(), env);
  expect(definitions.map((definition) => definition.name)).toEqual([
    "issuer",
    "gateway",
    "wallet-auth",
    "hospital",
    "attendant",
  ]);
  for (const definition of definitions) {
    expect(definition.options.env).toEqual(
      childEnvironment(definition.name, env),
    );
    expect(definition.options.env).not.toHaveProperty("NODE_OPTIONS");
    expect(definition.options.env).not.toHaveProperty("SVAGRANT_AGENT_TOKEN");
    expect(definition.options.windowsHide).toBe(true);
  }
});

test("PRIV-01 actual seed spawn passes only gateway seed configuration", () => {
  const spawn = vi.fn<NonNullable<Parameters<typeof seedGateway>[3]>>(() => ({
    pid: 1,
    output: [],
    stdout: Buffer.from("{}"),
    stderr: Buffer.from(""),
    status: 0,
    signal: null,
  }));
  seedGateway(
    process.cwd(),
    source,
    { account_ref: "account", principal_ref: "principal" },
    spawn,
  );
  expect(spawn).toHaveBeenCalledOnce();
  expect(spawn.mock.calls[0]?.[2]).toMatchObject({
    env: childEnvironment("gateway-seed", source),
    windowsHide: true,
  });
  expect(spawn.mock.calls[0]?.[2]?.env).not.toHaveProperty(
    "SVAGRANT_AGENT_TOKEN",
  );
});

test("PRIV-01 wallet and gateway environments exclude other domain credentials", () => {
  const wallet = childEnvironment("wallet-auth", source);
  expect(wallet.DATABASE_URL_WALLET_AUTH).toBe("TEST_PRIVATE_wallet");
  expect("DATABASE_URL_GATEWAY" in wallet).toBe(false);
  const gateway = childEnvironment("gateway", source);
  expect(gateway.DATABASE_URL_GATEWAY).toBe("TEST_PRIVATE_gateway");
  expect("DATABASE_URL_HOSPITAL" in gateway).toBe(false);
  expect("SVAGRANT_MEERA_PASSWORD" in gateway).toBe(false);
});
