import { runTool } from "./python.mjs";

// CLI only, with no "am I the entry file" check: a secrets scan that decides not
// to run would pass.
process.exitCode = runTool("gitleaks", process.argv.slice(2));
