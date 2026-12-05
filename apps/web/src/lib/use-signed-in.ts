import { useSession } from "@better-auth-ui/react";

import { authClient } from "@/lib/auth-client";

/**
 * Whether a Better Auth session exists. `isLoading` is true until the session query (shared with
 * the SSR-hydrated one) first resolves, so a guard can wait instead of treating "not known yet" as
 * signed out. Components that gate data calls on this must still tolerate the session ending
 * between renders.
 */
export function useSignedIn(): { isAuthenticated: boolean; isLoading: boolean } {
  const { data, isPending } = useSession(authClient);
  return { isAuthenticated: Boolean(data?.user), isLoading: isPending };
}
