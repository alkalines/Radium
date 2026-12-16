import { useNavigate } from "@tanstack/react-router";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { authClient } from "@/lib/auth-client";
import { PlaygroundPanel } from "./panel";
import type { PlaygroundStartIntent } from "@/components/window/window-tabs";

/**
 * The `/playground` screen: the owner-only Gateway workbench, rendered inside the Window's single
 * Playground Tab (the route renders nothing, so switching Tabs keeps this mounted). Members never
 * see the entry points, and the procedures refuse them server-side; a direct visit shows the same
 * boundary instead of a broken editor.
 */
export function PlaygroundScreen({
  generation,
  startIntent,
  onStartIntent,
}: {
  generation?: string;
  startIntent?: PlaygroundStartIntent;
  onStartIntent?: (intent: PlaygroundStartIntent) => void;
}) {
  const navigate = useNavigate();
  const { workspace, workspaceId, isLoading } = useWorkspace();
  const { data: session } = authClient.useSession();

  if (isLoading || !session) {
    return (
      <div className="flex h-full items-center justify-center" aria-busy="true">
        <Spinner className="text-muted-foreground" />
      </div>
    );
  }

  if (!workspace || workspace.role !== "owner" || !workspaceId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4">
        <h1 className="text-base font-medium">Playground</h1>
        <p className="max-w-md text-center text-sm text-muted-foreground">
          The Playground is available to the workspace owner. Members run configured models through
          chats instead.
        </p>
        <Button variant="outline" size="sm" onClick={() => void navigate({ to: "/" })}>
          Back to app
        </Button>
      </div>
    );
  }

  return (
    <PlaygroundPanel
      key={JSON.stringify([session.user.id, workspaceId])}
      generation={generation}
      startIntent={startIntent}
      onStartIntent={onStartIntent}
      userId={session.user.id}
      workspace={workspaceId}
    />
  );
}
