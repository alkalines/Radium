import { runCli } from "./cli/run.js";

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "local-ai command failed");
    process.exitCode = 1;
  });
}
