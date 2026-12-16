import type { JSONValue, LanguageModelV4Prompt, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import * as z from "zod";
import { ReasoningDetail } from "./openai/messages";

const routerMetadata = z.object({
  openrouter: z.object({ reasoning_details: z.array(ReasoningDetail) }),
});

type Continuation = {
  signature?: string;
  encrypted?: string;
  id?: string;
  redacted?: string;
  format?: string;
};

/** Decode provider-specific continuations without interpreting ciphertext as visible reasoning. */
export function routerReasoning(metadata: unknown): Continuation {
  const result: Continuation = {};
  if (!metadata) return result;
  const parsed = routerMetadata.safeParse(metadata);
  if (!parsed.success) return result;
  for (const detail of parsed.data.openrouter.reasoning_details) {
    if (detail.id) result.id = detail.id;
    if (detail.format) result.format = detail.format;
    if (detail.type === "reasoning.text" && detail.signature) result.signature = detail.signature;
    if (detail.type === "reasoning.encrypted" && detail.data) {
      if (detail.format === "anthropic-claude-v1") result.redacted = detail.data;
      else result.encrypted = detail.data;
    }
  }
  return result;
}

/** Encode a native continuation for an OpenRouter-routed follow-up turn. */
export function routerReplay(detail: Continuation & { text?: string }): {
  reasoning_details: JSONValue[];
} {
  const data = detail.encrypted ?? detail.redacted;
  const format =
    detail.format ?? (detail.encrypted ? "openai-responses-v1" : "anthropic-claude-v1");
  const identity = { format, ...(detail.id ? { id: detail.id } : {}) };
  if (data) return { reasoning_details: [{ ...identity, type: "reasoning.encrypted", data }] };
  if (detail.signature)
    return {
      reasoning_details: [
        {
          ...identity,
          type: "reasoning.text",
          text: detail.text ?? "",
          signature: detail.signature,
        },
      ],
    };
  return { reasoning_details: [] };
}

/** The OpenRouter SDK otherwise uses only the first part's details. The SDK has
 * already converted this attempt's public prompt; never mutate the caller's messages. */
export function collectRouterContinuations(prompt: LanguageModelV4Prompt) {
  for (const message of prompt) {
    if (message.role !== "assistant" || message.providerOptions?.openrouter?.reasoning_details)
      continue;
    let details: JSONValue[] | undefined;
    for (const part of message.content) {
      if (part.type !== "reasoning" && part.type !== "tool-call") continue;
      const entries = part.providerOptions?.openrouter?.reasoning_details;
      if (!Array.isArray(entries) || !entries.length) continue;
      if (!details) details = [];
      for (const entry of entries) details.push(entry);
    }
    if (details)
      message.providerOptions = {
        ...message.providerOptions,
        openrouter: { ...message.providerOptions?.openrouter, reasoning_details: details },
      };
  }
}

const encryptedDetail = z.object({
  type: z.literal("reasoning.encrypted"),
  data: z.string(),
  id: z.string().nullish(),
  format: z.string().nullish(),
});

/** The OpenRouter SDK emits no reasoning block for an encrypted-only turn.
 * Hold opaque details until we know whether a normal reasoning block carries them. */
export class RouterContinuations {
  private pending: JSONValue[] = [];
  private active = false;
  private sequence = 0;

  private flushPending(controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) {
    for (const detail of this.pending) {
      const id = `opaque-${this.sequence++}`;
      const providerMetadata = { openrouter: { reasoning_details: [detail] } };
      controller.enqueue({ type: "reasoning-start", id, providerMetadata });
      controller.enqueue({ type: "reasoning-end", id, providerMetadata });
    }
    this.pending = [];
  }

  observe(
    part: LanguageModelV4StreamPart,
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
  ) {
    if (part.type === "reasoning-start") {
      // Held encrypted continuations precede this block; emit them instead of discarding.
      this.flushPending(controller);
      this.active = true;
    } else if (part.type === "reasoning-end") {
      this.active = false;
    } else if (part.type === "raw" && !this.active) {
      const raw = part.rawValue;
      if (!raw || typeof raw !== "object" || !("choices" in raw) || !Array.isArray(raw.choices))
        return;
      const details: unknown = raw.choices[0]?.delta?.reasoning_details;
      if (!Array.isArray(details)) return;
      for (const detail of details) {
        const parsed = encryptedDetail.safeParse(detail);
        if (parsed.success) this.pending.push(parsed.data);
      }
    } else if (
      this.pending.length &&
      (part.type === "text-start" ||
        part.type === "tool-input-start" ||
        part.type === "tool-call" ||
        part.type === "finish")
    ) {
      this.flushPending(controller);
    }
  }
}
