import { useEffect, useMemo, useState } from "react";
import type { DashboardView } from "contracts/chatroom/dashboards";

import { openDashboardTitle } from "@/lib/crypto/dashboard-keys";
import { useKeyStatus } from "@/lib/crypto/use-key-status";

type TitledDashboard = Pick<DashboardView, "id" | "workspace" | "e2eeId" | "revision" | "title">;

/** A dashboard's title on this device. Only `open` carries decrypted text. */
export type OpenedTitle = { state: "loading" | "locked" | "failed" | "open"; text: string };

const LOADING: OpenedTitle = { state: "loading", text: "Dashboard" };
const LOCKED: OpenedTitle = { state: "locked", text: "Locked" };
const FAILED: OpenedTitle = { state: "failed", text: "Unable to decrypt" };

/**
 * Opens dashboard titles on this device whenever `rows` (query data, stable until it changes)
 * does. They stay in component memory and disappear with the keys.
 */
export function useDashboardTitles(
  rows: readonly TitledDashboard[] | undefined,
): (row: TitledDashboard) => OpenedTitle {
  const isUnlocked = useKeyStatus().state === "unlocked";
  const [opened, setOpened] = useState<ReadonlyMap<string, OpenedTitle>>(new Map());

  useEffect(() => {
    if (!isUnlocked) {
      setOpened(new Map());
      return;
    }
    let isCurrent = true;
    void Promise.all(
      (rows ?? []).map(async (row) => {
        if (!row.title) return [];
        try {
          const text = await openDashboardTitle(row, row.revision, row.title);
          return [[row.title.box, { state: "open", text }] as const];
        } catch {
          return [[row.title.box, FAILED] as const];
        }
      }),
    ).then((entries) => {
      if (isCurrent) setOpened(new Map(entries.flat()));
    });
    return () => {
      isCurrent = false;
    };
  }, [isUnlocked, rows]);

  return (row) => {
    if (!isUnlocked) return LOCKED;
    return (row.title && opened.get(row.title.box)) ?? LOADING;
  };
}

/** {@link useDashboardTitles} for one dashboard, `undefined` until it is loaded. */
export function useDashboardTitle(dashboard: TitledDashboard | undefined): OpenedTitle | undefined {
  const rows = useMemo(() => (dashboard ? [dashboard] : undefined), [dashboard]);
  const titleOf = useDashboardTitles(rows);
  return dashboard && titleOf(dashboard);
}
