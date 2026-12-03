import { expect, test } from "vitest";

import { serviceName } from "../src/index.js";

test("exports the hospital service name", () => {
  expect(serviceName).toBe("hospital");
});
