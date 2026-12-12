import { runCli } from "./cli/run.js";
import { LocalAiError } from "./errors.js";

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "local-ai command failed");
    // The engine's bounded output excerpt, when the failure carried one, so an on-host
    // operator debugging a pull/load sees why the engine refused — not just the code.
    if (error instanceof LocalAiError && error.detail !== undefined) {
      for (const line of error.detail) console.error(line);
    }
    process.exitCode = 1;
  });
}
