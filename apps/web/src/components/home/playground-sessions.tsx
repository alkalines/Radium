import { useNavigate } from "@tanstack/react-router";
import { connectors, type Operation } from "contracts/gateway/playground";
import {
  BinaryIcon,
  PlusIcon,
  ScanTextIcon,
  Trash2Icon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { generationTitle, usePlaygroundHistory } from "@/components/gateway/playground/history";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { useTRPCClient } from "@/lib/use-trpc";
import { formatRelativeTime, groupByRecency } from "./recency";

const operationIcons = {
  decisions: WorkflowIcon,
  extractions: ScanTextIcon,
  embeddings: BinaryIcon,
} satisfies Record<Operation, LucideIcon>;

/** Home's owner-only Playground filter, scoped to the current workspace. */
export function PlaygroundSessions({
  workspace,
  query,
  now,
}: {
  workspace: string;
  query: string;
  now: number;
}) {
  const navigate = useNavigate();
  const { data: session } = authClient.useSession();
  const client = useTRPCClient().gateway.playground;
  const history = usePlaygroundHistory(session?.user.id ?? "", workspace, !!session);
  if (history.isPending) return <p role="status">Loading generations…</p>;
  if (history.isError)
    return (
      <Button variant="outline" onClick={() => history.refetch()}>
        Retry loading generations
      </Button>
    );

  const search = query.trim().toLowerCase();
  const rows = history.data
    .map(({ id, request, createdAt }) => ({
      id,
      createdAt,
      operation: request.operation,
      model: request.body.model,
      title: generationTitle(request) || connectors[request.operation].label,
    }))
    .filter(({ title, model, operation }) =>
      `${title} ${model} ${operation}`.toLowerCase().includes(search),
    );

  async function remove(id: string) {
    try {
      await client.remove.mutate({ workspace, id });
      void history.refetch();
    } catch {
      toast.error("Could not delete generation.");
    }
  }

  return (
    <>
      <div className="flex items-center gap-2 px-3">
        <h1 className="flex-1 text-base font-medium">Playground</h1>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void navigate({ to: "/playground" })}
          aria-label="New generation"
        >
          <PlusIcon />
          New generation
        </Button>
      </div>
      {!rows.length && (
        <p className="px-3 text-sm text-muted-foreground">
          {search ? "No matching generations" : "No saved generations"}
        </p>
      )}
      {groupByRecency(rows, now, (row) => row.createdAt).map((group) => (
        <div key={group.label} className="flex flex-col gap-1">
          <h2 className="px-3 text-sm text-subtle-foreground">{group.label}</h2>
          {group.sessions.map(({ id, title, operation, model, createdAt }) => {
            const Icon = operationIcons[operation];
            return (
              <div
                key={id}
                className="group flex min-w-0 items-center rounded-xl pr-2 hover:bg-accent focus-within:bg-accent"
              >
                <button
                  type="button"
                  onClick={() => void navigate({ to: "/playground", search: { generation: id } })}
                  className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left"
                >
                  <Icon aria-label={connectors[operation].label} className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm" title={title}>
                      {title}
                    </span>
                    <code
                      className="block truncate text-[13px] text-muted-foreground"
                      title={model}
                    >
                      {model}
                    </code>
                  </span>
                  <span
                    className="text-xs text-muted-foreground tabular-nums"
                    title={new Date(createdAt).toLocaleString()}
                  >
                    {formatRelativeTime(createdAt, now)}
                  </span>
                </button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Delete ${title}`}
                  onClick={() => remove(id)}
                  className="pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                >
                  <Trash2Icon />
                </Button>
              </div>
            );
          })}
        </div>
      ))}
    </>
  );
}
