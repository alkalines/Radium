import { z } from "zod";

/**
 * Stable tile color identifiers accepted for workspace and Project appearance. The web app maps
 * each name to a `--tile-<name>` CSS token; `brand` is the Radium orange default. Colors are stored
 * in plaintext; icons travel inside the sealed name (`./names.ts`).
 */
export const TILE_COLOR_NAMES = [
  "brand",
  "red",
  "amber",
  "lime",
  "green",
  "teal",
  "sky",
  "blue",
  "violet",
  "pink",
  "slate",
] as const;

export const tileColorSchema = z.enum(TILE_COLOR_NAMES);

export type TileColorName = z.infer<typeof tileColorSchema>;

/** Default color for tiles without a supported color identifier. */
export const DEFAULT_TILE_COLOR: TileColorName = "brand";

/** Check whether an untrusted string is one of the supported tile colors. */
export function isTileColorName(value: string): value is TileColorName {
  return (TILE_COLOR_NAMES as readonly string[]).includes(value);
}

/** Resolve missing or retired color identifiers to the stable default. */
export function resolveTileColorName(value?: string | null): TileColorName {
  return value && isTileColorName(value) ? value : DEFAULT_TILE_COLOR;
}

/** Stable icon identifiers for workspace and Project tiles. */
export const WORKSPACE_ICON_NAMES = [
  "boxes",
  "briefcase",
  "code",
  "flask",
  "globe",
  "home",
  "palette",
  "rocket",
  "server",
  "sparkles",
  "users",
  "zap",
] as const;

export type WorkspaceIconName = (typeof WORKSPACE_ICON_NAMES)[number];

/** Default icon for tiles without a supported icon identifier. */
export const DEFAULT_WORKSPACE_ICON: WorkspaceIconName = "boxes";

/** Check whether an untrusted string is one of the supported icons. */
export function isWorkspaceIconName(value: string): value is WorkspaceIconName {
  return (WORKSPACE_ICON_NAMES as readonly string[]).includes(value);
}

/** Resolve missing or retired icon identifiers to the stable default. */
export function resolveWorkspaceIconName(value?: string | null): WorkspaceIconName {
  return value && isWorkspaceIconName(value) ? value : DEFAULT_WORKSPACE_ICON;
}
