import { Link, useNavigate } from "@tanstack/react-router";
import { useSession } from "@better-auth-ui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ThemeProvider, useTheme } from "next-themes";
import { useEffect, useRef, useState, type ReactNode } from "react";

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
 * App-wide providers. The identity is the Better Auth session cookie, read through `authClient`
 * and `trpc`; every read and write goes to packages/server.
 */
export function Providers({ children, trpc }: { children: ReactNode; trpc: TRPC }) {
  const navigate = useNavigate();

  return (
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
 * Query keys do not include the Better Auth identity, so discard the client cache before a
 * different user can reuse the previous user's data, and replace the Tab's socket, which carries
 * the previous identity's cookie. Descendants stay hidden until that is done.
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

  if (identityChanged) return null;
  return (
    <>
      {children}
      <EncryptionKeysLifecycle trpc={trpc} userId={userId} isSessionPending={isPending} />
      {userId ? (
        <LiveInvalidations trpc={trpc} onSessionEnded={() => void refetchSession()} />
      ) : null}
    </>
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
