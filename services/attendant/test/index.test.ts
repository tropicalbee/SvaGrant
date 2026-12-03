import { expect, test } from "vitest";

import { serviceName } from "../src/index.js";

test("exports the attendant service name", () => {
  expect(serviceName).toBe("attendant");
});
