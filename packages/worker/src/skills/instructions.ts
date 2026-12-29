import { realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  WORKER_INSTRUCTION_BYTES,
  WORKER_SEALED_RESULT_PLAINTEXT_BYTES,
  workerInstructionSchema,
  type WorkerEditResult,
  type WorkerInstruction,
} from "contracts/worker/tasks";
import { isWithinRoot, resolveWorkerEditPath } from "../edit/path-policy";
import { readConfinedText } from "./paths";

/** Resolve the read target before walking upward. No descent, siblings or root guidance. */
async function hostInstructions(directory: string, path: string) {
  const root = await realpath(directory);
  const checked = await resolveWorkerEditPath(root, path);
  const file = await realpath(checked.absolutePath);
  if (!isWithinRoot(relative(root, file))) return [];
  let current = dirname(file);
  let remaining = WORKER_INSTRUCTION_BYTES;
  const entries: WorkerInstruction[] = [];
  while (current !== root && remaining > 0 && entries.length < 128) {
    const location = join(current, "AGENTS.md");
    const text = await readConfinedText(root, location, remaining, true).catch(() => undefined);
    if (text?.trim()) {
      entries.push({ path: relative(root, location).split(sep).join("/"), text });
      remaining -= Buffer.byteLength(text);
    }
    current = dirname(current);
  }
  return entries;
}

/** Reserve the original JSON result first, accounting for escaping and UTF-8 separately. */
function attachInstructions(
  read: Extract<WorkerEditResult, { ok: true }>,
  entries: WorkerInstruction[],
): WorkerEditResult {
  const instructions: WorkerInstruction[] = [];
  let space =
    WORKER_SEALED_RESULT_PLAINTEXT_BYTES -
    Buffer.byteLength(JSON.stringify({ ...read, instructions }));
  let budget = WORKER_INSTRUCTION_BYTES;
  for (const entry of entries) {
    if (!workerInstructionSchema.safeParse(entry).success) continue;
    const size = Buffer.byteLength(JSON.stringify(entry)) + (instructions.length ? 1 : 0);
    const bytes = Buffer.byteLength(entry.text);
    if (size > space || bytes > budget) break;
    space -= size;
    budget -= bytes;
    instructions.push(entry);
  }
  return instructions.length ? { ...read, instructions } : read;
}

export type GuestInstructions = (
  sessionId: string,
  directory: string,
  path: string,
) => Promise<WorkerInstruction[]>;

/** Guidance is best-effort and must never displace or fail a successful file read. */
export async function withNestedInstructions(
  read: WorkerEditResult,
  context: {
    directory: string;
    path: string;
    sessionId: string;
    sandbox: boolean;
    guest?: GuestInstructions;
  },
): Promise<WorkerEditResult> {
  if (!read.ok) return read;
  const { directory, path, sessionId } = context;
  const timeout = Promise.withResolvers<WorkerInstruction[]>();
  const timer = setTimeout(() => timeout.resolve([]), 3000);
  try {
    const local = relative(directory, resolve(directory, path));
    if (!local || !isWithinRoot(local)) return read;
    const discovery = context.sandbox
      ? context.guest?.(sessionId, directory, local.split(sep).join("/"))
      : hostInstructions(directory, path);
    if (!discovery) return read;
    return attachInstructions(read, await Promise.race([discovery, timeout.promise]));
  } catch {
    return read;
  } finally {
    clearTimeout(timer);
  }
}
