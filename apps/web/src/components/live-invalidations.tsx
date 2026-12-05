import { useQueryClient } from "@tanstack/react-query";
import { useSubscription } from "@trpc/tanstack-react-query";
import { useEffect, useRef, useState } from "react";

import type { TRPC } from "@/lib/trpc";
import { usePageVisible } from "@/lib/use-page-visible";

/**
 * Keeps tRPC queries fresh: follows the signed-in user's invalidation feed (`live.invalidations`,
 * on the Tab's WebSocket) and invalidates the query keys each entry names. Render it only for a
 * signed-in identity, under the identity boundary that clears the query cache.
 *
 * While the page is hidden the subscription stops, so background Tabs neither hold server
 * followers nor refetch; on return it resumes after the last event it saw and replays only what
 * was missed. A `reset` (resume point no longer retained) refetches every tRPC query. A refused
 * resubscribe (`UNAUTHORIZED`: the server closed the socket because the session ended) asks
 * `onSessionEnded` to re-read the session.
 */
export function LiveInvalidations({
  trpc,
  onSessionEnded,
}: {
  trpc: TRPC;
  onSessionEnded: () => void;
}) {
  const queryClient = useQueryClient();
  const visible = usePageVisible();
  const lastEventId = useRef<string | null>(null);
  // Changes only while hidden, so the running subscription is never restarted by it.
  const [resumeFrom, setResumeFrom] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) setResumeFrom(lastEventId.current);
  }, [visible]);

  useSubscription(
    trpc.live.invalidations.subscriptionOptions(
      { lastEventId: resumeFrom },
      {
        enabled: visible,
        onData: ({ id, data: event }) => {
          lastEventId.current = id;

          if (event.type === "sync") {
            if (event.reset) void queryClient.invalidateQueries({ queryKey: trpc.pathKey() });
            return;
          }

          // tRPC query keys are `[path, { input, type }]`; TanStack matches these as prefixes.
          for (const key of event.data.keys) {
            const queryKey =
              key.input === undefined ? [key.path] : [key.path, { input: key.input }];
            void queryClient.invalidateQueries({ queryKey });
          }
        },
        onError: (error) => {
          if (error.data?.code === "UNAUTHORIZED") onSessionEnded();
        },
      },
    ),
  );

  return null;
}
