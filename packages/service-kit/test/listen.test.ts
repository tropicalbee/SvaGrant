import { expect, test } from "vitest";

import { listenAddress } from "../src/listen.js";

const at = (env: NodeJS.ProcessEnv) => listenAddress(env, "HOSPITAL", 3003);
const url = "http://hospital.svagrant.localhost:4100";

test("H2-START an unset service listens on localhost and its default port", () => {
  expect(at({})).toEqual({ host: "localhost", port: 3003 });
});

test("H2-START the bind host setting replaces localhost", () => {
  expect(at({ SVAGRANT_BIND_HOST: " 0.0.0.0 " }).host).toBe("0.0.0.0");
});

test("H2-START the port setting wins over the URL port, which wins over the default", () => {
  expect(
    at({ SVAGRANT_HOSPITAL_PORT: "4200", SVAGRANT_HOSPITAL_URL: url }).port,
  ).toBe(4200);
  expect(at({ SVAGRANT_HOSPITAL_URL: url }).port).toBe(4100);
});

test("H2-START each service reads only its own settings", () => {
  const env = { SVAGRANT_HOSPITAL_PORT: "4200" };
  expect(listenAddress(env, "WALLET_AUTH", 3002).port).toBe(3002);
});

test("H2-START wallet-auth reads its own port and URL settings", () => {
  const wallet = (env: NodeJS.ProcessEnv) =>
    listenAddress(env, "WALLET_AUTH", 3002).port;
  expect(wallet({ SVAGRANT_WALLET_AUTH_PORT: "4300" })).toBe(4300);
  expect(wallet({ SVAGRANT_WALLET_AUTH_URL: url })).toBe(4100);
});

test("H2-START an https address without a port keeps the default port", () => {
  expect(
    at({ SVAGRANT_HOSPITAL_URL: "https://hospital.example.com" }).port,
  ).toBe(3003);
});

test("H2-START blank settings count as unset", () => {
  expect(
    at({
      SVAGRANT_BIND_HOST: "  ",
      SVAGRANT_HOSPITAL_PORT: "",
      SVAGRANT_HOSPITAL_URL: " ",
    }),
  ).toEqual({ host: "localhost", port: 3003 });
});

test.each([
  ["SVAGRANT_HOSPITAL_PORT", "0"],
  ["SVAGRANT_HOSPITAL_PORT", "65536"],
  ["SVAGRANT_HOSPITAL_PORT", "3003x"],
  ["SVAGRANT_HOSPITAL_PORT", "1.5"],
  ["SVAGRANT_HOSPITAL_PORT", "-1"],
  ["SVAGRANT_HOSPITAL_PORT", "1e3"],
  ["SVAGRANT_HOSPITAL_URL", "not a url TEST_PRIVATE"],
  ["SVAGRANT_HOSPITAL_URL", "http://localhost:0"],
])("H2-START %s=%s is refused without repeating it", (name, value) => {
  // The exact message is the whole proof that the value is not in it.
  expect(() => at({ [name]: value })).toThrow(
    new RegExp(`^Invalid setting ${name}$`),
  );
});
