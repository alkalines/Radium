import { useEffect, useMemo, useRef, useState } from "react";
import { ACTION_STEPS, Renderer, useTriggerAction } from "@openuidev/react-lang";
import { createParser } from "@openuidev/lang-core";
import { validateOpenUi } from "chatroom/tools/openui-validation";
import { MAX_RUNNING_DASHBOARD_CALLS } from "contracts/chatroom/dashboards";
import { toast } from "sonner";

import { ProgramSource } from "@/components/session/openui";
import { ProgramFrame } from "@/components/session/openui-renderer";
import { intelligentLibrary } from "@/components/session/openui-intelligent";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Spinner } from "@/components/ui/spinner";
import { useTRPCClient } from "@/lib/use-trpc";
import { dashboardLibrary, QueryFailures } from "./dashboard-library";

const parser = createParser(intelligentLibrary.toJSONSchema());

/** One write the viewer is asked to approve; the server lets exactly this call run, once. */
type PendingMutation = {
  name: string;
  args: Record<string, unknown>;
  settle: (isApproved: boolean) => void;
};

/** The tools a program calls, as `server.tool` names, and the ids of its queries. */
function programCalls(program: string) {
  const { queryStatements, mutationStatements } = parser.parse(program);
  // The validator admits literal tool names only.
  const [queries, mutations] = [queryStatements, mutationStatements].map((statements) =>
    statements.flatMap(({ toolAST }) => (toolAST?.k === "Str" ? [toolAST.v] : [])),
  );
  return {
    queryIds: queryStatements.map((statement) => statement.statementId),
    queries: new Set(queries),
    mutations: new Set(mutations),
  };
}

let running = 0;
const waiting: (() => void)[] = [];

/** Holds calls back beyond what the server runs at once for one viewer, over every open Tab. */
async function withSlot<T>(run: () => Promise<T>): Promise<T> {
  if (running >= MAX_RUNNING_DASHBOARD_CALLS) {
    const slot = Promise.withResolvers<void>();
    waiting.push(slot.resolve);
    await slot.promise;
  } else {
    running++;
  }
  try {
    return await run();
  } finally {
    // The place passes straight to the next call, so `running` stays correct.
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/**
 * A saved dashboard with live data. Every query and approved write is a request of the viewer;
 * `refreshes` counts presses of the Refresh button, and each one runs all queries again.
 */
export default function DashboardRenderer({
  dashboardId,
  program,
  refreshes,
}: {
  dashboardId: string;
  program: string;
  refreshes: number;
}) {
  const client = useTRPCClient();
  // The last call outlives the question so the dialog keeps its text while it animates closed.
  const [pending, setPending] = useState<PendingMutation>();
  const [isAsking, setIsAsking] = useState(false);
  // The server checks each call again; this keeps the page to the components and calls it knows.
  const calls = useMemo(
    () =>
      validateOpenUi(program, { version: 3, htmlView: true, dashboard: "any" }).ok
        ? programCalls(program)
        : undefined,
    [program],
  );

  const toolProvider = useMemo(() => {
    const split = (name: string) => {
      const dot = name.indexOf(".");
      return { server: name.slice(0, dot), tool: name.slice(dot + 1) };
    };
    const query = (name: string) => (args: Record<string, unknown>) =>
      withSlot(async () => {
        const call = { kind: "query" as const, ...split(name), args };
        return (await client.dashboards.run.mutate({ dashboard: dashboardId, call })).data;
      });
    const mutation = (name: string) => async (args: Record<string, unknown>) => {
      const answer = Promise.withResolvers<boolean>();
      setPending({ name, args, settle: answer.resolve });
      setIsAsking(true);
      const isApproved = await answer.promise;
      if (!isApproved) throw new Error("You did not approve this action.");
      const call = { ...split(name), args };
      try {
        const { approval } = await client.dashboards.approve.mutate({
          dashboard: dashboardId,
          call,
        });
        const { data } = await withSlot(() =>
          client.dashboards.run.mutate({
            dashboard: dashboardId,
            call: { kind: "mutation", ...call, approval },
          }),
        );
        return data;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "The action failed.");
        throw error;
      }
    };
    // A tool used both ways is read-only, or no query could name it, so it needs no approval.
    return Object.fromEntries([
      ...[...(calls?.mutations ?? [])].map((name) => [name, mutation(name)] as const),
      ...[...(calls?.queries ?? [])].map((name) => [name, query(name)] as const),
    ]);
  }, [calls, client, dashboardId]);

  function settle(isApproved: boolean) {
    pending?.settle(isApproved);
    setIsAsking(false);
  }

  if (!calls) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          This version of the app cannot show the dashboard. Its source is below.
        </p>
        <ProgramSource code={program} />
      </div>
    );
  }
  return (
    <>
      <ProgramFrame version={3}>
        {(openLink) => (
          <Renderer.Root
            library={dashboardLibrary}
            response={program}
            toolProvider={toolProvider}
            publishObservability={false}
            queryLoader={<Spinner className="absolute top-0 right-0 text-muted-foreground" />}
            onAction={(event) => {
              if (event.type === "open_url") openLink(event.params.url);
            }}
          >
            <RefreshQueries refreshes={refreshes} queryIds={calls.queryIds} />
            <QueryFailures>
              <Renderer.DefaultContent />
            </QueryFailures>
          </Renderer.Root>
        )}
      </ProgramFrame>

      <AlertDialog
        open={isAsking}
        onOpenChange={(isOpen) => {
          if (!isOpen) settle(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Run this action?</AlertDialogTitle>
            <AlertDialogDescription>
              The dashboard wants to call <span className="font-mono">{pending?.name}</span> for
              you, once, with these values.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <pre className="max-h-64 overflow-auto rounded-md bg-muted p-3 font-mono text-[13px]">
            {JSON.stringify(pending?.args, null, 2)}
          </pre>
          <AlertDialogFooter>
            <AlertDialogCancel>Deny</AlertDialogCancel>
            <AlertDialogAction onClick={() => settle(true)}>Run</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Runs every query again on each press, keeping the filters and the data shown meanwhile. */
function RefreshQueries({ refreshes, queryIds }: { refreshes: number; queryIds: string[] }) {
  const triggerAction = useTriggerAction();
  const handled = useRef(refreshes);
  useEffect(() => {
    if (handled.current === refreshes) return;
    handled.current = refreshes;
    void triggerAction("", undefined, {
      steps: queryIds.map((statementId) => ({
        type: ACTION_STEPS.Run,
        refType: "query",
        statementId,
      })),
    });
  }, [queryIds, refreshes, triggerAction]);
  return null;
}
