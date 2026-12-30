import { expect, test, vi } from "vitest";
import { childEnvironment } from "../environment.mts";
import { runnerDefinition, serviceDefinitions, withDefaults } from "../up.mts";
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
  SVAGRANT_PAGE_URL: "page-url",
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
      expect(env.SVAGRANT_PAGE_URL).toBe("page-url");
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

test("AUTH-05 the gateway reads no address header before its own check", () => {
  const env = { ...source, SVAGRANT_GATEWAY_URL: "http://localhost:3000" };
  const gateway = serviceDefinitions(process.cwd(), env).find(
    (definition) => definition.name === "gateway",
  );
  expect(gateway?.args).toContain("--no-proxy-headers");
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

test("H3-RUNS the runner gets the gateway's public key and the agent token, and no other secret", () => {
  const env = withDefaults({
    ...source,
    SVAGRANT_GATEWAY_URL: "http://localhost:3000",
    SVAGRANT_GATEWAY_PUBLIC_JWK_FILE: "public-key",
    SVAGRANT_RATE_LIMITS: "off",
  });
  const runner = runnerDefinition(process.cwd(), env);
  expect(runner.url).toBe("http://agent-runner.svagrant.localhost:3006");
  expect(runner.options.env).toEqual({
    PATH: "runtime-path",
    SystemRoot: "runtime-root",
    TEMP: "runtime-temp",
    TMP: "runtime-tmp",
    SVAGRANT_GATEWAY_URL: "http://localhost:3000",
    SVAGRANT_AGENT_TOKEN: source.SVAGRANT_AGENT_TOKEN,
    SVAGRANT_GATEWAY_PUBLIC_JWK_FILE: "public-key",
    SVAGRANT_RUNNER_URL: runner.url,
    SVAGRANT_RATE_LIMITS: "off",
  });
  expect(childEnvironment("wallet-auth", env).SVAGRANT_GUESTS).toBe("on");
  expect(childEnvironment("hospital", env)).not.toHaveProperty(
    "SVAGRANT_GUESTS",
  );
  expect(withDefaults({ SVAGRANT_GUESTS: "off" }).SVAGRANT_GUESTS).toBe("off");
});

test("H4-PASS the check token reaches only the hospital, and its hash only the attendant", () => {
  const env = {
    ...source,
    SVAGRANT_ATTENDANT_CHECK_TOKEN: "TEST_PRIVATE_check_token",
    SVAGRANT_ATTENDANT_CHECK_TOKEN_SHA256: "check-hash",
  };
  for (const service of [
    "issuer",
    "gateway",
    "wallet-auth",
    "hospital",
    "attendant",
    "agent-runner",
    "agent",
  ] as const) {
    const child = childEnvironment(service, env);
    expect("SVAGRANT_ATTENDANT_CHECK_TOKEN" in child).toBe(
      service === "hospital",
    );
    expect("SVAGRANT_ATTENDANT_CHECK_TOKEN_SHA256" in child).toBe(
      service === "attendant",
    );
  }
});

test("H3-LIMITS the gateway gets the same limit settings as the Node services", () => {
  const limits = {
    SVAGRANT_RATE_LIMITS: "off",
    SVAGRANT_TRUSTED_PROXY: "192.0.2.1",
  };
  expect(childEnvironment("gateway", limits)).toEqual(limits);
});
