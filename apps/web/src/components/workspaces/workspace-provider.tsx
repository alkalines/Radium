import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { WorkspaceSummary as WorkspaceRow } from "contracts/workspaces/workspace";

import type { Id } from "backend/convex/_generated/dataModel";
import { useSignedIn } from "@/lib/use-signed-in";
import { selectWorkspace } from "@/lib/workspace-selection";
import { useDecryptedNames, type Named } from "@/lib/crypto/use-decrypted-names";
import { useTRPC } from "@/lib/use-trpc";

/** Workspace summary exposed to the active workspace context and its consumers: the server row plus its opened name and icon. */
export type WorkspaceSummary = Named<WorkspaceRow>;

type WorkspaceContextValue = {
  workspaces: WorkspaceSummary[];
  workspace?: WorkspaceSummary;
  /** The active workspace's ID, typed as the Convex ID that the domains not yet moved to packages/server still take. */
  workspaceId?: Id<"workspaces">;
  isLoading: boolean;
  error: { message: string } | null;
  setWorkspace: (workspaceId: string) => void;
};

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);
const STORAGE_KEY = "radium.workspace";
const NO_WORKSPACES: WorkspaceRow[] = [];

/**
 * Loads the signed-in user's workspaces (the server creates the personal one at sign-up) and
 * persists the active selection in browser storage.
 */
export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const trpc = useTRPC();
  const { isAuthenticated, isLoading: authLoading } = useSignedIn();
  const { data, isPending, error } = useQuery(
    trpc.workspaces.list.queryOptions(undefined, { enabled: isAuthenticated }),
  );
  const pendingSelection = useRef<string | undefined>(undefined);
  const [preferredId, setPreferredId] = useState<string>();

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) setPreferredId(stored);
  }, []);

  const workspaces = useDecryptedNames(data ?? NO_WORKSPACES, "workspaces");
  // A create/restore mutation can resolve before the list query includes its result.
  // Keep the selection pending instead of immediately falling back to the old workspace.
  const workspace = selectWorkspace(workspaces, preferredId, pendingSelection.current);

  useEffect(() => {
    if (
      pendingSelection.current &&
      workspaces.some((item) => item.id === pendingSelection.current)
    ) {
      pendingSelection.current = undefined;
    }
  }, [workspaces]);

  useEffect(() => {
    if (!workspace) return;
    setPreferredId((current) => (current === workspace.id ? current : workspace.id));
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, workspace.id);
    }
  }, [workspace]);

  function setWorkspace(workspaceId: string) {
    pendingSelection.current = workspaces.some((item) => item.id === workspaceId)
      ? undefined
      : workspaceId;
    setPreferredId(workspaceId);
    if (typeof window !== "undefined") window.localStorage.setItem(STORAGE_KEY, workspaceId);
  }

  return (
    <WorkspaceContext.Provider
      value={{
        workspaces,
        workspace,
        workspaceId: workspace?.id as Id<"workspaces"> | undefined,
        isLoading: authLoading || (isAuthenticated && isPending),
        error,
        setWorkspace,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
}

/**
 * Read the accessible workspace list, current selection, loading/errors, and
 * selection callback; throws outside `WorkspaceProvider`.
 */
export function useWorkspace(): WorkspaceContextValue {
  const context = useContext(WorkspaceContext);
  if (!context) throw new Error("useWorkspace must be used inside WorkspaceProvider.");
  return context;
}
