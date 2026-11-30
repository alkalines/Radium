import { Link, useNavigate } from "@tanstack/react-router";
import { useSession } from "@better-auth-ui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { ConvexQueryCacheProvider } from "convex-helpers/react/cache";
import { ConvexQueryCacheContext } from "convex-helpers/react/cache/provider";
import { ThemeProvider, useTheme } from "next-themes";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { authClient } from "@/lib/auth-client";
import { useFrontendLogger } from "@/lib/logging";
import { reconnectTabSocket, type TRPC } from "@/lib/trpc";
import { useSignedIn } from "@/lib/use-signed-in";
import { keyManager } from "@/lib/crypto/key-manager";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { MotionProvider } from "@/lib/motion";
import { themePlugin } from "@/lib/auth/theme-plugin";
import { AuthProvider } from "./auth/auth-provider";
import { LiveInvalidations } from "./live-invalidations";
import { WorkspaceProvider } from "./workspaces/workspace-provider";
import { WorkspaceKeySync } from "./workspaces/workspace-key-sync";
import { TooltipProvider } from "./ui/tooltip";

/**
 * App-wide providers. Convex stays unauthenticated: its data moves to packages/server domain by
 * domain, and until then Convex functions that need an identity answer "Unauthenticated". The
 * identity itself is the Better Auth session cookie, read through `authClient` and `trpc`.
 */
export function Providers({
  children,
  convexClient,
  trpc,
}: {
  children: ReactNode;
  convexClient: ConvexReactClient;
  trpc: TRPC;
}) {
  const navigate = useNavigate();

  return (
    <ConvexProvider client={convexClient}>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
        <AuthProvider
          authClient={authClient}
          redirectTo="/"
          navigate={navigate}
          plugins={[themePlugin({ useTheme })]}
          Link={Link}
        >
          <IdentityQueryCache trpc={trpc}>
            <OperationalLogging>
              <WorkspaceProvider>
                <MotionProvider>
                  <TooltipProvider>
                    <WorkspaceKeySync />
                    {children}
                  </TooltipProvider>
                </MotionProvider>
              </WorkspaceProvider>
            </OperationalLogging>
          </IdentityQueryCache>
        </AuthProvider>
      </ThemeProvider>
    </ConvexProvider>
  );
}

function OperationalLogging({ children }: { children: ReactNode }) {
  const log = useFrontendLogger();
  const { isAuthenticated, isLoading } = useSignedIn();
  const hasLoggedAppLoad = useRef(false);

  useEffect(() => {
    if (isLoading || !isAuthenticated || hasLoggedAppLoad.current) return;
    hasLoggedAppLoad.current = true;
    log({ level: "info", event: "app.loaded", metadata: { runtime: "browser" } });
  }, [isAuthenticated, isLoading, log]);

  return children;
}

/**
 * Query keys do not include the Better Auth identity, so discard the client cache (Convex and
 * tRPC data alike) before a different user can reuse the previous user's data, and replace the
 * Tab's socket, which carries the previous identity's cookie. The
 * convex-helpers subscription cache (Home's paginated lists) stays mounted with
 * its descendants hidden, and `ReleaseCachedQueries` ends the subscriptions they
 * left idle at once instead of after the cache's expiration.
 */
function IdentityQueryCache({ children, trpc }: { children: ReactNode; trpc: TRPC }) {
  const queryClient = useQueryClient();
  const { data: session, isPending, refetch: refetchSession } = useSession(authClient);
  const userId = session?.user.id;
  const [cacheIdentity, setCacheIdentity] = useState<{
    initialized: boolean;
    userId?: string;
  }>({ initialized: false });
  const identityChanged =
    !isPending && cacheIdentity.initialized && cacheIdentity.userId !== userId;

  useEffect(() => {
    if (isPending) return;

    if (!cacheIdentity.initialized) {
      setCacheIdentity({ initialized: true, userId });
      return;
    }

    if (!identityChanged) return;

    // The previous user's keys must not survive into another identity (or a signed-out tab).
    if (cacheIdentity.userId) void keyManager.forget(cacheIdentity.userId);

    // Hide descendants until the previous user's identity-scoped data is gone.
    queryClient.removeQueries({ queryKey: ["convexQuery"] });
    queryClient.removeQueries({ queryKey: trpc.pathKey() });
    reconnectTabSocket();
    setCacheIdentity({ initialized: true, userId });
  }, [
    cacheIdentity.initialized,
    cacheIdentity.userId,
    identityChanged,
    isPending,
    queryClient,
    trpc,
  ]);

  // Unmounted subscriptions stay open five minutes, so a quick return to Home reuses its pages.
  return (
    <ConvexQueryCacheProvider expiration={5 * 60_000}>
      {identityChanged ? <ReleaseCachedQueries /> : children}
      {/* Absent while the previous user's cached key status is being purged. */}
      {identityChanged ? null : (
        <EncryptionKeysLifecycle trpc={trpc} userId={userId} isSessionPending={isPending} />
      )}
      {identityChanged || !userId ? null : (
        <LiveInvalidations trpc={trpc} onSessionEnded={() => void refetchSession()} />
      )}
    </ConvexQueryCacheProvider>
  );
}

/**
 * Binds the key manager to the signed-in user. Whether the account has keys comes from tRPC
 * `e2ee.myKeyStatus`; no answer yet (loading, or the session ended between renders) decides
 * nothing, because treating it as "no keys" would delete freshly unlocked keys right after
 * sign-in. A server-side identity that differs from the unlocked one (reset with new keys on
 * another device) locks this tab.
 */
function EncryptionKeysLifecycle({
  trpc,
  userId,
  isSessionPending,
}: {
  trpc: TRPC;
  userId: string | undefined;
  isSessionPending: boolean;
}) {
  const { data: serverKeys } = useQuery(
    trpc.e2ee.myKeyStatus.queryOptions(undefined, { enabled: userId !== undefined }),
  );
  const keyStatus = useKeyStatus();

  useEffect(() => {
    if (isSessionPending) return;
    if (!userId) {
      void keyManager.attachSession(null, false);
      return;
    }
    if (!serverKeys) return;
    void keyManager.attachSession({ id: userId }, serverKeys.state === "ready");
  }, [isSessionPending, serverKeys, userId]);

  const serverKeyId = serverKeys?.state === "ready" ? serverKeys.keyId : null;
  const unlockedKeyId = keyStatus.state === "unlocked" ? keyStatus.keyId : null;
  useEffect(() => {
    if (serverKeyId && unlockedKeyId && serverKeyId !== unlockedKeyId) void keyManager.lock();
  }, [serverKeyId, unlockedKeyId]);

  return null;
}

/**
 * Ends every idle cached subscription now. Rendered in place of the hidden descendants, so it runs
 * after their unmount has left all of the previous identity's subscriptions idle.
 */
function ReleaseCachedQueries() {
  const { registry } = useContext(ConvexQueryCacheContext);
  useEffect(() => {
    if (!registry) return;
    for (const [key, entry] of registry.queries) {
      if (entry.evictTimer === null) continue;
      clearTimeout(entry.evictTimer);
      entry.unsub();
      registry.queries.delete(key);
      registry.idle -= 1;
    }
  }, [registry]);
  return null;
}
