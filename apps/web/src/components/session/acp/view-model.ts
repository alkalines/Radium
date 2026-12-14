import type { ChatStatus, UIMessage } from "ai";
import type { AcpItem, AcpSessionStatus, AcpStopReason } from "contracts/acp/contract";
import { acpItemsInOrder, type AcpTimeline } from "contracts/acp/fold";
import { acpModelName, inferModelAuthor, modelKey } from "contracts/acp/models";
import type { TodoItem } from "contracts/chatroom/tools";
import type { RunState } from "@/components/agentic/agent-status";
import { modelDisplayName } from "@/components/models/model-options";
import { acpToolPart, type AcpNoticePart, type AcpToolItem, type AcpToolPart } from "./parts";

type CachedMessage = {
  items: readonly AcpItem[];
  live: boolean;
  turnEnded: string;
  message: UIMessage;
  /** The turn's stamped model label; absent when the turn recorded none (replayed history). */
  model?: string;
};

/** Per-Session cache: only the turn whose item identities changed gets a new message object. */
export function createAcpViewModel() {
  let cache = new Map<string, CachedMessage>();
  let previousPlan: AcpItem | undefined;
  let todos: TodoItem[] | undefined;

  /** `shownFrom` leaves out items older than that order (history still arriving). */
  return (timeline: AcpTimeline, status: AcpSessionStatus | undefined, shownFrom?: number) => {
    const groups: AcpItem[][] = [];
    let plan: AcpItem | undefined;
    for (const item of acpItemsInOrder(timeline)) {
      if (item.kind === "plan") {
        plan = item;
        continue;
      }
      if (shownFrom !== undefined && item.order < shownFrom) continue;
      const previous = groups.at(-1);
      if (item.kind === "user" || !previous || previous[0]?.kind === "user") groups.push([item]);
      else previous.push(item);
    }
    const nextCache = new Map<string, CachedMessage>();
    const messageModels = new Map<string, string>();
    const messages = groups.map((items): UIMessage => {
      const first = items[0]!;
      const user = first.kind === "user";
      const id = `${user ? "user" : "assistant"}:${first.id}`;
      const latest = groups.at(-1) === items;
      const live = !user && status === "running" && !timeline.turn?.ended && latest;
      const turnEnded = items.map((item) =>
        item.kind === "tool" ? openToolTurnEnd(item, latest, timeline, status) : undefined,
      );
      const turnEndedKey = turnEnded.join();
      const cached = cache.get(id);
      if (
        cached &&
        cached.live === live &&
        cached.turnEnded === turnEndedKey &&
        cached.items.length === items.length &&
        items.every((item, index) => cached.items[index] === item)
      ) {
        nextCache.set(id, cached);
        if (cached.model) messageModels.set(id, cached.model);
        return cached.message;
      }
      const stamped = items.find((item) => item.model)?.model;
      const stampedName = stamped ? acpModelName(stamped.id, stamped.name) : undefined;
      const model = stamped
        ? modelDisplayName({
            slug: modelKey(stamped.id),
            name: stampedName!,
            author: inferModelAuthor(stamped.id, stampedName!),
          })
        : undefined;
      if (model) messageModels.set(id, model);
      const parts: UIMessage["parts"] = items.flatMap((item, index): UIMessage["parts"] => {
        switch (item.kind) {
          case "user":
          case "agent":
            return [
              {
                type: "text",
                text: item.text,
                state: live && item === items.at(-1) ? "streaming" : "done",
              },
            ];
          case "thought":
            return [
              {
                type: "reasoning",
                text: item.text,
                state: live && item === items.at(-1) ? "streaming" : "done",
                // Same extra field built-in turns persist on their reasoning parts.
                ...(item.duration !== undefined ? { duration: item.duration } : {}),
              },
            ];
          case "tool":
            return [acpToolPart(item, turnEnded[index])];
          case "notice":
            return [{ type: "data-acp-notice", id: item.id, data: item } satisfies AcpNoticePart];
          case "plan":
            return [];
        }
      });
      const message: UIMessage = { id, role: user ? "user" : "assistant", parts };
      nextCache.set(id, { items, live, turnEnded: turnEndedKey, message, model });
      return message;
    });
    cache = nextCache;
    if (previousPlan !== plan) {
      previousPlan = plan;
      todos =
        plan?.kind === "plan"
          ? plan.entries.map(({ content, status }) => ({ content, status }))
          : undefined;
    }
    return { messages, todos, messageModels };
  };
}

/**
 * How a tool call still open renders once its turn is over, from durable data only: a later
 * prompt, the stream's `turn.end`, or a Session no longer busy each end the turn (ACP v1 has no
 * cancelled tool status). `undefined` while the turn may still run.
 */
function openToolTurnEnd(
  item: AcpToolItem,
  latest: boolean,
  timeline: AcpTimeline,
  status: AcpSessionStatus | undefined,
): AcpToolPart["acp"]["turnEnded"] {
  if (item.status === "completed" || item.status === "failed") return undefined;
  const turn = timeline.turn;
  if (!latest || (turn && item.turnId && item.turnId !== turn.id)) return "cancelled";
  if (turn?.ended) return turn.error ? "failed" : "cancelled";
  if (status === "failed") return "failed";
  if (status === "idle" || status === "ended") return "cancelled";
  return undefined;
}

/** Durable status wins; live items refine only a running turn, never Worker presence. */
export function acpRunState(
  status: AcpSessionStatus | undefined,
  stopReason: AcpStopReason | undefined,
  timeline: AcpTimeline,
): RunState {
  if (status === "starting") return "queued";
  if (status === "awaiting") return "awaiting";
  if (status === "failed") return "failed";
  if (status === "idle") {
    if (stopReason === "cancelled") return "cancelled";
    if (stopReason === "end_turn") return "succeeded";
  }
  if (status !== "running") return "idle";
  if (timeline.turn?.ended) return "streaming";
  const items = acpItemsInOrder(timeline);
  const current = items.filter((item) => !timeline.turn || item.turnId === timeline.turn.id);
  const latest = current.findLast(
    (item) => item.kind === "thought" || item.kind === "agent" || item.kind === "tool",
  );
  if (latest?.kind === "thought") return "thinking";
  if (latest?.kind === "agent") return "streaming";
  if (current.some((item) => item.kind === "tool" && item.status === "in_progress"))
    return "executing";
  return "streaming";
}

export function acpChatStatus(status: AcpSessionStatus | undefined): ChatStatus {
  if (status === "starting") return "submitted";
  if (status === "running" || status === "awaiting") return "streaming";
  return "ready";
}
