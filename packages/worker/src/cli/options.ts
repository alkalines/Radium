import { defaultStateDirectory } from "../auth/state.js";
import { WorkerProtocolError } from "../protocol.js";

/** Commands supported by the Worker command-line interface. */
export type Command = "setup" | "pair" | "start" | "status" | "refresh" | "forget";

/** Parsed command options; setup credentials are deliberately absent. */
export interface CliOptions {
  stateDirectory: string;
  yes: boolean;
}

/** CLI usage text, including credential-store choices and aliases. */
export const HELP = `Radium Worker

  setup        Enroll using a masked prompt or stdin
  add-token    Alias for setup (the one-time code is never saved)
  pair         Pair an enrolled Worker with E2EE keys from a pairing code (masked prompt or stdin)
  start        Run the authenticated outbound server connection and serve tasks (pair first)
  status       Show local enrollment metadata, without making network requests
  refresh      Recover pending enrollment and verify a fresh access-token exchange
  forget       Delete this machine's saved identity (does not revoke it remotely)
  forget-token Alias for forget

Options:
  --state-dir PATH    State directory (default: ~/.radium-worker)
  --yes              Confirm local removal, forget only
  --help             Show this help

Credential storage:
  RADIUM_WORKER_CREDENTIAL_STORE=keyring (default), auto, or file
  auto permits a protected-file fallback when the OS keyring is unavailable.

Machine metrics:
  RADIUM_WORKER_METRICS_INTERVAL_MS   Sampling cadence in ms (default: 20000, minimum: 10000).
  Invalid values fall back to the default. Sampling is local and emit-only; the server
  never configures it.

Docker Sandboxes (optional, sbx >= 0.39.0):
  RADIUM_WORKER_SANDBOX_KIT           Native sandbox kit (default: built-in shell).
  RADIUM_WORKER_SANDBOX_NETWORK       Native sandbox network allowlist, comma-separated
                                      bare hostnames (default: deny all egress).

Run without a command in a terminal to open the interactive menu.`;

/** Map documented aliases to the internal command set and reject unknown commands. */
export function normalizeCommand(command: string): Command {
  if (command === "add-token") return "setup";
  if (command === "forget-token") return "forget";
  if (["setup", "pair", "start", "status", "refresh", "forget"].includes(command)) {
    return command as Command;
  }

  throw new WorkerProtocolError("Unknown command; use --help");
}

/** Parse only options supported by the selected command. */
export function parseOptions(args: string[], command: Command): CliOptions {
  if (args[0] === "--") args = args.slice(1);
  const options: CliOptions = {
    stateDirectory: defaultStateDirectory(),
    yes: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];

    if (flag === "--yes" && command === "forget") {
      options.yes = true;
    } else if (value && !value.startsWith("--") && flag === "--state-dir") {
      options.stateDirectory = value;
      index += 1;
    } else {
      throw new WorkerProtocolError("Unsupported or missing option; use --help");
    }
  }
  return options;
}
