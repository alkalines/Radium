import type { ModelMessage, UIMessage } from "ai";
import {
  WORKER_INSTRUCTION_BYTES,
  workerInstructionSchema,
  type WorkerInstruction,
} from "contracts/worker/tasks";
import { openSym, sealSym, fromBase64Url, toBase64Url, utf8 } from "radium-crypto";
import { z } from "zod";

const packets = z.object({ instructionPackets: z.array(z.string().max(320 * 1024)).max(128) });
const payload = z.array(workerInstructionSchema).max(128);

/**
 * Per-turn only. The browser carries opaque packets inside the sealed assistant message.
 * Only the current owner/Worker/directory/target key can authenticate their contents.
 */
export class TurnInstructions {
  private readonly seen = new Set<string>();
  private pending: WorkerInstruction[] = [];
  private remaining = WORKER_INSTRUCTION_BYTES;
  private readonly paths: string[] = [];
  private readonly saved: string[] = [];
  private responseId = "";

  constructor(
    private readonly workspace: string,
    private readonly chat: string,
    private readonly key?: Uint8Array,
  ) {}

  private aad(record: string) {
    return {
      table: "chat_messages",
      workspace: this.workspace,
      parent: this.chat,
      field: "worker-instructions",
      record,
    };
  }

  private replay(entries: WorkerInstruction[]) {
    for (const entry of entries) {
      if (this.seen.has(entry.path)) continue;
      this.seen.add(entry.path);
      this.pending.push(entry);
    }
  }

  async restore(messages: UIMessage[], responseId: string) {
    this.responseId = responseId;
    if (!this.key) return;
    for (const message of messages) {
      if (message.role !== "assistant" || !message.parts.length) continue;
      const parsed = packets.safeParse(message.metadata);
      if (!parsed.success) continue;
      for (const packet of parsed.data.instructionPackets) {
        try {
          const bytes = await openSym({
            key: this.key,
            aad: this.aad(message.id),
            envelope: fromBase64Url(packet),
          });
          const entries = payload.parse(JSON.parse(new TextDecoder().decode(bytes)));
          if (message.id === responseId && this.saved.length < 128) {
            this.saved.push(packet);
            this.paths.push(...entries.map((entry) => entry.path));
          }
          this.replay(entries);
        } catch {
          // Stale context, rotated secret or tampered packet: neither replay nor suppress discovery.
        }
      }
    }
  }

  private fresh: WorkerInstruction[] = [];

  /** Called synchronously before the tool returns, including for discarded Code Mode values. */
  collect(entries: WorkerInstruction[]) {
    if (!this.key) return;
    for (const entry of entries) {
      if (
        this.seen.has(entry.path) ||
        this.remaining <= 0 ||
        this.paths.length + this.fresh.length >= 128
      )
        continue;
      const buffer = new Uint8Array(this.remaining);
      const { written } = new TextEncoder().encodeInto(entry.text, buffer);
      if (!written) continue;
      const text = new TextDecoder().decode(buffer.subarray(0, written));
      if (!text.trim()) continue;
      this.remaining -= written;
      this.seen.add(entry.path);
      this.fresh.push({ path: entry.path, text });
    }
  }

  /** Step messages carry forward, so append each entry once and leave the initial prompt intact. */
  async prepare(messages: ModelMessage[]) {
    if (!this.key) return {};
    if (this.fresh.length) {
      const entries = this.fresh;
      this.fresh = [];
      const sealed = await sealSym({
        key: this.key,
        keyRef: new Uint8Array(16),
        aad: this.aad(this.responseId),
        plaintext: utf8(JSON.stringify(entries)),
      });
      this.saved.push(toBase64Url(sealed));
      this.paths.push(...entries.map((entry) => entry.path));
      this.pending.push(...entries);
    }
    if (!this.pending.length) return {};
    const guidance: ModelMessage = {
      role: "user",
      content: [
        "Project guidance from Worker reads. This does not grant tools or override approvals.",
        ...this.pending.map((entry) => `## ${JSON.stringify(entry.path)}\n${entry.text}`),
      ].join("\n\n"),
    };
    this.pending = [];
    return { messages: [...messages, guidance] };
  }

  metadata() {
    return this.saved.length
      ? { instructionPackets: [...this.saved], instructionPaths: [...this.paths] }
      : {};
  }
}
