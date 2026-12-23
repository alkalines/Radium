import { z } from "zod";

const repairsSchema = z.object({
  openUiRepairs: z.array(z.object({ source: z.string().min(1), code: z.string() })),
});

/**
 * A program that did not render (`source`, exactly as fenced) and the one shown in its place. Both
 * are the same when no repair helped, or when only the closing fence was missing.
 */
export type OpenUiRepair = z.infer<typeof repairsSchema>["openUiRepairs"][number];

/** Repairs recorded in an assistant message's metadata. */
export function openUiRepairs(metadata: unknown): OpenUiRepair[] {
  return repairsSchema.safeParse(metadata).data?.openUiRepairs ?? [];
}

export type InlineBlock =
  | { kind: "markdown"; text: string; offset: number }
  | { kind: "program"; code: string; offset: number; closed: boolean };

/** Preserve Markdown byte-for-byte around standalone OpenUI fences, including fenced examples. */
export function inlineBlocks(text: string): InlineBlock[] {
  const blocks: InlineBlock[] = [];
  let fence: { marker: string; offset: number; start: number; ui: boolean } | undefined;
  let cursor = 0;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const marker = match[1];
    if (!marker) continue;
    const info = match[2]?.trim();
    const end = match.index + match[0].length;
    if (!fence) {
      if (marker[0] === "`" && info?.includes("`")) continue;
      const ui = marker === "```" && (info === "openui-lang" || info === "openui");
      fence = { marker, offset: match.index, start: end, ui };
      continue;
    }
    if (info || !marker.startsWith(fence.marker)) continue;
    if (fence.ui) {
      if (cursor < fence.offset)
        blocks.push({ kind: "markdown", text: text.slice(cursor, fence.offset), offset: cursor });
      blocks.push({
        kind: "program",
        code: text.slice(fence.start, match.index),
        offset: fence.offset,
        closed: true,
      });
      cursor = end;
    }
    fence = undefined;
  }
  const end = fence?.ui ? fence.offset : text.length;
  if (cursor < end)
    blocks.push({ kind: "markdown", text: text.slice(cursor, end), offset: cursor });
  if (fence?.ui)
    blocks.push({
      kind: "program",
      code: text.slice(fence.start),
      offset: fence.offset,
      closed: false,
    });
  return blocks;
}
