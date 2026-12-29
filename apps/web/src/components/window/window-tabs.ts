import type { Operation } from "contracts/gateway/playground";

/**
 * Playground Tab only: the operation and Temporary choice a fresh workbench starts with after
 * leaving a saved generation. Carried on the Tab because clearing the URL generation remounts
 * the workbench (keyed by generation); session-only and stripped when Tabs persist, so a reload
 * never resurrects Temporary mode.
 */
export type PlaygroundStartIntent = { operation: Operation; temporary: boolean };

/** A Project's display hint for a Tab icon: its name, tile color name, and icon name. */
export type TabProjectHint = { name: string; color?: string; icon?: string };

/**
 * One open Tab. Tabs are client UI state (`docs/Interface_Design.md` §4): they hold only IDs and
 * display hints, and session content always loads from the backend.
 */
export type SessionTab = {
  /** Stable for the Tab's lifetime, including when a draft becomes a saved chat. */
  id: string;
  /**
   * What the Tab shows. A session Tab (default) holds a chat or a draft; the single Playground
   * Tab holds the workbench, so leaving it for another Tab keeps the experiment mounted.
   */
  kind?: "playground" | "dashboard";
  /** Saved chat; absent while the Tab is an unsent `New session` draft. */
  chatId?: string;
  /** Last known title, shown before the chat loads. */
  title?: string;
  /** Last known Project, shown as the Tab icon before the chat loads; absent without a Project. */
  project?: TabProjectHint;
  /** Dashboard Tab only: the dashboard it shows. */
  dashboard?: string;
  /** Playground Tab only: the saved generation it was opened with, kept across Tabs. */
  generation?: string;
  /** Playground Tab only: seed for the next fresh workbench; see {@link PlaygroundStartIntent}. */
  playgroundStart?: PlaygroundStartIntent;
};

type PersistedWindow = { tabs: SessionTab[] };

// Open Tabs live in localStorage, never Convex (spec §4). Bump the version suffix whenever the
// persisted shape changes incompatibly so an old shape is ignored instead of misread; additive
// optional fields (the `project` hint, the Playground `kind`) keep the key because older entries
// still validate.
const storageKey = "radium.tabs.v1";

/**
 * Reads the persisted Tabs. Storage can be unavailable or hold anything (another version, manual
 * edits), so invalid entries are dropped rather than trusted.
 */
export function readPersistedTabs(): SessionTab[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];

    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || !("tabs" in parsed)) return [];
    if (!Array.isArray(parsed.tabs)) return [];

    return parsed.tabs.filter(isSessionTab);
  } catch {
    return [];
  }
}

/** Persists the Tabs; failures leave Tabs alive for the visit only. The Playground start seed is
 *  session-only (it can enable Temporary mode), so it is stripped rather than persisted. */
export function writePersistedTabs(tabs: SessionTab[]) {
  const value: PersistedWindow = {
    tabs: tabs.map(({ playgroundStart: _seed, ...tab }) => tab),
  };

  try {
    window.localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // Storage can be unavailable (private mode, blocked site data); Tabs then last for the visit.
  }
}

export function newTabId() {
  return `tab-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * The one Playground Tab's id. Fixed rather than random: the screen is a singleton, so opening
 * the Playground from a draft, from Home, or from a generation link focuses the same Tab instead
 * of stacking workbenches, and its persisted entry is recognizable.
 */
export const playgroundTabId = "playground";

function isSessionTab(value: unknown): value is SessionTab {
  if (typeof value !== "object" || value === null) return false;
  if (!("id" in value) || typeof value.id !== "string") return false;
  if (
    "kind" in value &&
    value.kind !== undefined &&
    value.kind !== "playground" &&
    value.kind !== "dashboard"
  ) {
    return false;
  }
  if (!hasValidOptionalString(value, "chatId")) return false;
  if (!hasValidOptionalString(value, "title")) return false;
  if ("project" in value && value.project !== undefined && !isTabProjectHint(value.project)) {
    return false;
  }
  if (!hasValidOptionalString(value, "generation")) return false;
  if (!hasValidOptionalString(value, "dashboard")) return false;
  if (
    "playgroundStart" in value &&
    value.playgroundStart !== undefined &&
    !isPlaygroundStartIntent(value.playgroundStart)
  ) {
    return false;
  }
  return true;
}

function hasValidOptionalString(value: object, field: string): boolean {
  if (!(field in value)) return true;
  const fieldValue: unknown = Reflect.get(value, field);
  return fieldValue === undefined || typeof fieldValue === "string";
}

function isTabProjectHint(value: unknown): value is TabProjectHint {
  if (typeof value !== "object" || value === null) return false;
  if (!("name" in value) || typeof value.name !== "string") return false;
  if ("color" in value && value.color !== undefined && typeof value.color !== "string") {
    return false;
  }
  if ("icon" in value && value.icon !== undefined && typeof value.icon !== "string") {
    return false;
  }
  return true;
}

function isPlaygroundStartIntent(value: unknown): value is PlaygroundStartIntent {
  if (typeof value !== "object" || value === null) return false;
  if (!("operation" in value) || typeof value.operation !== "string") return false;
  if (!("temporary" in value) || typeof value.temporary !== "boolean") return false;
  return true;
}
