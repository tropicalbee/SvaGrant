import { listenAddress } from "../../../packages/service-kit/src/listen.js";
import { limitSettings } from "../../../packages/service-kit/src/rate-limit.js";
import { buildRunnerApp } from "./app.js";
import { loadRunnerConfig } from "./config.js";

const config = await loadRunnerConfig(process.env, process.cwd());
const address = listenAddress(process.env, "RUNNER", 3006);
const app = buildRunnerApp({ ...config, ...limitSettings(process.env) });
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close();
  });
try {
  await app.listen(address);
} catch {
  await app.close();
  throw new Error("Agent runner startup failed");
}
