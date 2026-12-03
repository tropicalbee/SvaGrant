import { expect, test } from "vitest";

import { serviceName } from "../src/index.js";

test("exports the synthetic-issuer service name", () => {
  expect(serviceName).toBe("synthetic-issuer");
});
