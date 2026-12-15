import { randomUUID } from "node:crypto";
import { indexedDB } from "fake-indexeddb";
import { WalletStore } from "../../packages/wallet-core/src/index.js";
import { loadStory, meeraBooking, profileClaims } from "./family.mts";
import { UUID_PATTERN } from "./private-values.mts";
import type { Run } from "./lib.mts";

// Meera's booking through the private-intent form. `--workflow <id>` attaches to a
// workflow an LLM agent created; the script then plays only the citizen.
const wallet = new WalletStore({
  indexedDB,
  databaseName: `svagrant-e2e-${randomUUID()}`,
});
let run: Run | undefined;
try {
  const args = process.argv.slice(2);
  const attachedWorkflow =
    args.length === 2 && args[0] === "--workflow" && UUID_PATTERN.test(args[1]!)
      ? args[1]
      : undefined;
  if (args.length && !attachedWorkflow) throw new Error();
  const loaded = await loadStory(wallet);
  run = loaded.story.run;
  await meeraBooking(
    loaded.story,
    loaded.seed,
    profileClaims(loaded.profiles, "meera"),
    undefined,
    attachedWorkflow,
  );
  run.finish();
} catch {
  console.error(`End-to-end check failed: ${run?.step ?? "configuration"}`);
  process.exitCode = 1;
} finally {
  await wallet.close();
}
