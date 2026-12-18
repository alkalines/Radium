import { z } from "zod";
import { skillCatalogEntrySchema, skillNameSchema } from "./tasks";

/** Shared constraints for Worker files and bundled skills. `allowed-tools` is advisory only. */
export const skillFrontmatterSchema = z.object({
  name: skillNameSchema,
  description: skillCatalogEntrySchema.shape.description,
  license: z.string().optional(),
  compatibility: z.string().max(500).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  "allowed-tools": z.string().optional(),
});
export type SkillCatalogEntry = z.infer<typeof skillCatalogEntrySchema>;

/** The caller supplies its YAML decoder; contracts remain independent of a runtime parser. */
export function skillDocumentSchema(decode: (header: string) => unknown) {
  return z.string().transform((source, ctx) => {
    const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
    if (match?.[1]) {
      try {
        const parsed = skillFrontmatterSchema.safeParse(decode(match[1]));
        if (parsed.success) return { ...parsed.data, body: source.slice(match[0].length) };
      } catch {
        // Parser errors may quote private input. Return only a fixed issue.
      }
    }
    ctx.addIssue({ code: "custom", message: "Invalid skill document" });
    return z.NEVER;
  });
}
