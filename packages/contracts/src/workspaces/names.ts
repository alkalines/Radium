import type { AadParts } from "radium-crypto";
import { z } from "zod";

import { keyIdSchema } from "../e2ee/account";

/** Maximum length of a workspace or Project display name. */
export const MAX_DISPLAY_NAME_LENGTH = 80;

/** What clients show for a workspace or Project without a sealed name. */
export const DEFAULT_WORKSPACE_NAME = "Workspace";
export const DEFAULT_PROJECT_NAME = "Project";

/**
 * Normalize a user-entered workspace or Project name to one line with collapsed whitespace,
 * truncated to {@link MAX_DISPLAY_NAME_LENGTH}. Throws `"<label> name is required."` when
 * nothing but whitespace remains.
 */
export function normalizeDisplayName(name: string, label: "Workspace" | "Project"): string {
  const normalized = name
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) throw new Error(`${label} name is required.`);
  return normalized.slice(0, MAX_DISPLAY_NAME_LENGTH);
}

/** Upper bound of a sealed name box in bytes (capsule + padded envelope). */
export const MAX_SEALED_NAME_BYTES = 16_384;

/**
 * A workspace or Project name and icon sealed to the workspace **member** key of `epoch`
 * (`keyId`), so every member can open it and the server never sees the plaintext. `box` is the
 * capsule followed by the envelope, as unpadded base64url. Clients render the default name
 * ({@link DEFAULT_WORKSPACE_NAME} / {@link DEFAULT_PROJECT_NAME}) and icon while it is absent.
 *
 * Convex stored the same box as `legacyContent` with `kind: "workspace_member"`; imported rows copy
 * the bytes verbatim, which is why the AAD ({@link sealedNameAad}) keeps its `legacy-v1` domain.
 */
export const sealedNameSchema = z.object({
  keyId: keyIdSchema,
  epoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  box: z
    .string()
    .min(1)
    .max(Math.ceil((MAX_SEALED_NAME_BYTES * 4) / 3))
    .regex(/^[A-Za-z0-9_-]+$/, "expected unpadded base64url"),
});

export type SealedName = z.infer<typeof sealedNameSchema>;

/** The plaintext inside a sealed name box (UTF-8 JSON). */
export const sealedNameContentSchema = z.object({
  name: z.string(),
  icon: z.string().optional(),
});

export type SealedNameContent = z.infer<typeof sealedNameContentSchema>;

/**
 * AAD of a sealed name: binds the box to its table (`"workspaces"` / `"projects"`), row id and
 * workspace. Byte-identical to Convex's `legacyAad(table, record, workspace)` so imported names
 * still open.
 */
export function sealedNameAad(
  table: "workspaces" | "projects",
  record: string,
  workspace: string,
): AadParts {
  return { workspace, parent: "legacy-v1", table, record, field: "legacy" };
}
