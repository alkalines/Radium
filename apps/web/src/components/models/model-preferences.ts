import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useSignedIn } from "@/lib/use-signed-in";
import { useTRPC } from "@/lib/use-trpc";

const noModels: string[] = [];

/**
 * The signed-in user's model preferences (`preferences.*`): pinned models show first in a
 * `Pinned` group and hidden models leave pickers unless currently selected. User-level, so they
 * follow the user across workspaces; slugs of models a workspace cannot route are simply unused.
 * ACP agent models pin as `acp:<agentId>:<model>` (see `ModelPicker`'s `pinScope`).
 * Setters report failures with a toast; pinning un-hides and hiding un-pins on the server.
 */
export function useModelPreferences() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { isAuthenticated } = useSignedIn();
  const { data } = useQuery(
    trpc.preferences.get.queryOptions(undefined, { enabled: isAuthenticated }),
  );
  // The server also announces the change on the live feed; refreshing here makes the picker follow at once.
  const onSuccess = () => queryClient.invalidateQueries(trpc.preferences.get.queryFilter());
  const setModelPinnedMutation = useMutation(
    trpc.preferences.setModelPinned.mutationOptions({ onSuccess }),
  );
  const setModelHiddenMutation = useMutation(
    trpc.preferences.setModelHidden.mutationOptions({ onSuccess }),
  );

  async function setModelPinned(model: string, pinned: boolean) {
    try {
      await setModelPinnedMutation.mutateAsync({ model, pinned });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update pinned models.");
    }
  }

  async function setModelHidden(model: string, hidden: boolean) {
    try {
      await setModelHiddenMutation.mutateAsync({ model, hidden });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update hidden models.");
    }
  }

  return {
    pinnedModels: data?.pinnedModels ?? noModels,
    hiddenModels: data?.hiddenModels ?? noModels,
    isLoading: data === undefined,
    setModelPinned,
    setModelHidden,
  };
}
