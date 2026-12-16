import { useQuery } from "@tanstack/react-query";
import type { ConnectorRequest } from "contracts/gateway/playground";
import { useTRPCClient } from "@/lib/use-trpc";

/** Scope saved payloads to the signed-in owner even across account switches. */
export function usePlaygroundHistory(userId: string, workspace: string, enabled = true) {
  const client = useTRPCClient().gateway.playground;
  return useQuery({
    enabled,
    queryKey: ["playground-history", userId, workspace],
    queryFn: async () => {
      const entries = await client.history.query({ workspace });
      return entries.map(({ result, ...entry }) => ({
        ...entry,
        result: { ...result, body: result.body },
      }));
    },
    refetchOnMount: "always",
  });
}

export function generationTitle(request: ConnectorRequest) {
  if (request.operation === "decisions") {
    const { state, questions } = request.body;
    return (
      (typeof state === "string" && state.trim().slice(0, 80)) || Object.keys(questions).join(", ")
    );
  }
  if (request.operation === "extractions") {
    const { state, fields } = request.body;
    return state?.trim().slice(0, 80) || Object.keys(fields).join(", ");
  }
  const input = request.body.input;
  return (typeof input === "string" ? input : input[0]).slice(0, 80);
}
