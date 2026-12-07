import { useState } from "react";
import { QueryObserver, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { LogInIcon, LogOutIcon } from "lucide-react";

import type { AcpAuthMethod } from "contracts/acp/contract";
import { signAcpCommand } from "./acp-crypto";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";

/** Fallback poll of a followed command, should its finish invalidation be missed. */
const COMMAND_POLL_MS = 3_000;

/** The Worker reports a fixed code instead of free text; these explain the ones it can send. */
const COMMAND_ERRORS: Record<string, string> = {
  ACP_UNSIGNED: "The Worker refused an unsigned command.",
  ACP_FORBIDDEN: "The Worker did not accept this command from you.",
  ACP_EXPIRED: "The command expired before the Worker ran it.",
};

/** Agent authentication stays on the Worker; only the issuing owner follows the command. */
export function AcpAgentAuth({
  workspace,
  worker,
  agentId,
  name,
  authMethods,
  logout = false,
  menuLabel,
}: {
  workspace: string;
  worker: string;
  agentId: string;
  name: string;
  authMethods: AcpAuthMethod[];
  logout?: boolean;
  /** Settings renders the same authentication flow inside the agent's actions menu. */
  menuLabel?: string;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);

  /**
   * Resolves when the command is done and rejects when it failed or is gone. The observer keeps
   * `acp.command` active, so the invalidation feed refetches it when the Worker finishes, and
   * outlives this component (the menu closes while the Worker signs in).
   */
  async function follow(commandId: string) {
    const observer = new QueryObserver(queryClient, {
      ...trpc.acp.command.queryOptions({ workspace, commandId }),
      refetchInterval: COMMAND_POLL_MS,
    });
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const unsubscribe = observer.subscribe(({ data, error }) => {
      if (error) reject(error);
      else if (data === null) reject(new Error("The command is no longer available."));
      else if (data?.status === "done") resolve();
      else if (data?.status === "failed")
        reject(
          new Error(
            COMMAND_ERRORS[data.error ?? ""] ?? "The agent could not complete this on the Worker.",
          ),
        );
    });
    try {
      await promise;
    } finally {
      unsubscribe();
    }
  }

  async function start(methodId?: string) {
    if (busy || (!logout && methodId === undefined)) return;
    setBusy(true);
    try {
      const command = logout
        ? ({ kind: "logout", agentId } as const)
        : ({ kind: "authenticate", agentId, methodId: methodId! } as const);
      // Only a sealed command the owner signed for this Worker reaches the agent.
      const signed = await signAcpCommand({
        workspaceId: workspace,
        workerId: worker,
        chatId: "",
        command,
      });
      const { commandId } = logout
        ? await client.acp.logout.mutate({ workspace, worker, agentId, signed })
        : await client.acp.authenticate.mutate({
            workspace,
            worker,
            agentId,
            methodId: methodId!,
            signed,
          });
      // Keep following after the picker closes, and dispose immediately on a terminal result.
      await follow(commandId);
      toast.success(`${name}: ${logout ? "signed out" : "signed in"}.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not authenticate the agent.");
    } finally {
      setBusy(false);
    }
  }

  const methods = authMethods.filter((method) => method.type === "agent");
  if (menuLabel) {
    if (logout) {
      return (
        <DropdownMenuItem
          disabled={busy}
          onSelect={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          <LogOutIcon />
          {busy ? "Signing out…" : menuLabel}
        </DropdownMenuItem>
      );
    }
    return (
      <>
        {methods.map((method) => (
          <DropdownMenuItem
            key={method.id}
            disabled={busy}
            title={method.description}
            onSelect={(event) => {
              event.preventDefault();
              void start(method.id);
            }}
          >
            <LogInIcon />
            {busy
              ? "Signing in…"
              : methods.length === 1
                ? menuLabel
                : `${menuLabel} · ${method.name}`}
          </DropdownMenuItem>
        ))}
        {authMethods.some((method) => method.type === "terminal") || methods.length === 0 ? (
          <DropdownMenuItem disabled title="Use the agent's own CLI on the Worker machine.">
            <LogInIcon />
            {menuLabel} · use CLI
          </DropdownMenuItem>
        ) : null}
      </>
    );
  }

  if (logout)
    return (
      <Button size="xs" variant="outline" disabled={busy} onClick={() => void start()}>
        {busy ? "Signing out…" : "Sign out"}
      </Button>
    );
  return (
    <div className="flex flex-col items-start gap-1.5">
      {methods.map((method) => (
        <Button
          key={method.id}
          size="xs"
          variant="outline"
          disabled={busy}
          title={method.description}
          onClick={() => void start(method.id)}
        >
          {busy ? "Signing in…" : methods.length === 1 ? "Sign in" : `Sign in · ${method.name}`}
        </Button>
      ))}
      {authMethods.some((method) => method.type === "terminal") || methods.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Sign in on the Worker machine with the agent's own CLI
        </p>
      ) : null}
    </div>
  );
}
