import { useEffect, useMemo, useState } from "react";
import { DEFAULT_PROJECT_NAME, DEFAULT_WORKSPACE_NAME, type SealedName } from "contracts/workspaces/names";
import { useKeyStatus } from "./use-key-status";
import { openSealedName } from "./names";
import { secretGeneration } from "./runtime";

type NamedRow = { id: string; sealedName: SealedName | null };
/** A row with its display name and icon filled in. */
export type Named<T> = T & { name: string; icon?: string };

/**
 * Rows with their opened display names. A row without a sealed name shows the default name and no
 * icon. Decrypted names stay in component memory and disappear synchronously on lock/input
 * changes; while locked (or when opening fails) a sealed name reads "Encrypted name".
 * `workspace` is the workspace of Project rows; Workspace rows are their own.
 */
export function useDecryptedNames<T extends NamedRow>(
  rows: readonly T[],
  table: "workspaces" | "projects",
  workspace?: string,
): Named<T>[] {
  const status = useKeyStatus();
  const generation = secretGeneration();
  const [opened, setOpened] = useState<{ source: readonly T[]; generation: number; rows: Named<T>[] }>();
  const defaultName = table === "workspaces" ? DEFAULT_WORKSPACE_NAME : DEFAULT_PROJECT_NAME;
  const placeholders = useMemo(
    () =>
      rows.map((row): Named<T> =>
        row.sealedName ? { ...row, name: "Encrypted name", icon: undefined } : { ...row, name: defaultName, icon: undefined },
      ),
    [rows, defaultName],
  );
  useEffect(() => {
    let active = true;
    setOpened(undefined);
    if (status.state !== "unlocked" || !rows.some((row) => row.sealedName)) return;
    void Promise.all(
      rows.map(async (row): Promise<Named<T>> => {
        if (!row.sealedName) return { ...row, name: defaultName, icon: undefined };
        try {
          const value = await openSealedName(row.sealedName, {
            table,
            record: row.id,
            workspace: table === "workspaces" ? row.id : (workspace ?? ""),
          });
          return { ...row, name: value.name, icon: value.icon };
        } catch {
          return { ...row, name: "Encrypted name", icon: undefined };
        }
      }),
    ).then((result) => {
      if (active && generation === secretGeneration()) setOpened({ source: rows, generation, rows: result });
    });
    return () => {
      active = false;
    };
  }, [rows, table, workspace, status, generation, defaultName]);
  if (status.state === "unlocked" && opened?.source === rows && opened.generation === generation) return opened.rows;
  return placeholders;
}
