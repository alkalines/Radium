import { open } from "node:fs/promises";

import { extractConfigEvidence } from "../reference/resolve.js";
import type { KvEvidence } from "../types.js";
import type { DockerRunner } from "./docker.js";

const PREFIX_BYTES = 64 * 1024;

/** The HFQM config is followed by tokenizer JSON and a binary index. Only decode
 * the complete top-level config object; braces in quoted strings are not delimiters. */
function embeddedConfig(text: string): unknown {
  let depth = 0;
  let start = -1;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === "\\") {
      i++;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (char === "{") {
      if (depth === 1 && /"config"\s*:\s*$/.test(text.slice(Math.max(0, i - 64), i))) start = i;
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 1 && start >= 0) return JSON.parse(text.slice(start, i + 1));
      if (depth <= 0) break;
    }
  }
  return undefined;
}

export interface HipfireHeader {
  kv: KvEvidence;
  trainedMaxContext?: number;
}

/** Read only a local CLI-listed artifact, never a user reference or HTTP path. */
export async function readHipfireHeader(
  path: string,
  container: { runner: DockerRunner; name: string } | undefined,
  signal?: AbortSignal,
): Promise<HipfireHeader | undefined> {
  if (!path.startsWith("/") || path.split("/").includes("..") || signal?.aborted) return;
  let bytes: Buffer;
  if (container) {
    // The runner transports UTF-8 text, not binary. od keeps the header offsets intact.
    const result = await container.runner.run(
      ["exec", container.name, "od", "-An", "-v", "-tx1", "-N", String(PREFIX_BYTES), path],
      { signal, timeoutMs: 3000 },
    );
    if (result.exitCode !== 0) return;
    bytes = Buffer.from(result.stdout.replace(/\s/g, ""), "hex");
  } else {
    const file = await open(path, "r");
    try {
      if (!(await file.stat()).isFile()) return;
      const buffer = Buffer.alloc(PREFIX_BYTES);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      bytes = buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  }
  if (
    bytes.length <= 32 ||
    bytes.toString("utf8", 0, 4) !== "HFQM" ||
    bytes.readUInt32LE(4) !== 1 ||
    bytes.readBigUInt64LE(16) !== 32n
  )
    return;
  const end = Number(bytes.readBigUInt64LE(24));
  if (end <= 32) return;
  const config = embeddedConfig(bytes.toString("utf8", 32, Math.min(end, bytes.length)));
  const { kv, trainedMaxContext } = extractConfigEvidence(config);
  if (!kv || Math.max(kv.layers, kv.headDim, kv.kvHeads) > 100_000) return;
  return {
    kv,
    trainedMaxContext:
      trainedMaxContext && trainedMaxContext <= 10_000_000 ? trainedMaxContext : undefined,
  };
}
