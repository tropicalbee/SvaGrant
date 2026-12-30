import { expect, test } from "vitest";

import { cn } from "./utils";

test("a size token is a size: a colour does not replace it", () => {
  expect(cn("text-body", "text-muted-foreground")).toBe(
    "text-body text-muted-foreground",
  );
  expect(cn("text-body", "text-frame")).toBe("text-frame");
});
