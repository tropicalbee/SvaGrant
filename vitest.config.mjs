import { configDefaults, defineConfig } from "vitest/config";

// Keeps a root run away from the test copies under .scratch (ISSUE-044).
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, ".scratch/**"] },
});
