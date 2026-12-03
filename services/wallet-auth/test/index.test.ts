import { expect, test } from "vitest";

import { serviceName } from "../src/index.js";

test("exports the wallet-auth service name", () => {
  expect(serviceName).toBe("wallet-auth");
});
