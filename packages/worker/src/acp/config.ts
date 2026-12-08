import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { forbiddenAgentEnv, type AcpAgentDefinition } from "contracts/acp/contract";

/** Resolve on the Worker's PATH, or require an executable file for explicit paths. */
export async function resolveAgentCommand(command: string): Promise<string | null> {
  if (!command.includes("/")) return Bun.which(command);
  const path = resolve(command);
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile() ? path : null;
  } catch {
    return null;
  }
}

/**
 * Environment for a sandbox-backend agent: the definition's own env only, through the same
 * forbidden-key checks. Nothing is inherited from the Worker process (no `RADIUM_*`, no host
 * credentials, and never a Gateway-expanded entry — Gateway env expansion does not apply here).
 */
export function sandboxEnvironment(definition: AcpAgentDefinition): Record<string, string> {
  const env: Record<string, string> = {};
  for (const { name, value } of definition.env) {
    if (forbiddenAgentEnv(name) || /^RADIUM_/i.test(name)) {
      throw new Error(`Unsafe environment key: ${name}`);
    }
    env[name] = value;
  }
  return env;
}

/** Remove machine credentials/config before applying the validated owner-defined overrides. */
export function agentEnvironment(
  definition: AcpAgentDefinition,
  extra: { name: string; value: string }[] = [],
): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^RADIUM_/i.test(key)),
  );
  for (const rows of [definition.env, extra])
    for (const { name, value } of rows) {
      if (forbiddenAgentEnv(name)) throw new Error(`Unsafe environment key: ${name}`);
      env[name] = value;
    }
  return env;
}
