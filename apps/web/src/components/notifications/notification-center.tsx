import { useEffect, useLayoutEffect, useRef } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";

import { useSignedIn } from "@/lib/use-signed-in";
import { keyManager } from "@/lib/crypto/key-manager";
import { openNotification } from "@/lib/crypto/notification-content";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { toast } from "sonner";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import {
  NOTIFICATION_OPEN_MESSAGE,
  currentPushSubscription,
  notificationPermission,
  notificationWorker,
  pushSubscriptionFields,
  showSystemNotification,
} from "./browser-notifications";
import { playNotificationSound, primeNotificationAudio } from "./notification-sounds";
import { NotificationToaster, showNotificationToast } from "./notification-toast";

type NotificationView = RouterOutputs["notifications"]["recent"][number];

/**
 * A tab without focus waits this long before claiming, so a focused tab (where the user is
 * looking) gets the sound when several tabs are open.
 */
const BACKGROUND_CLAIM_DELAY_MS = 1_500;

function isViewing(notification: NotificationView, activeChatId: string | undefined) {
  return (
    notification.chat !== undefined &&
    notification.chat === activeChatId &&
    document.visibilityState === "visible" &&
    document.hasFocus()
  );
}

/**
 * The open-tab channel of notification delivery (`packages/observability/src/notifications/notify.ts`). Every
 * open tab watches the user's recent notifications and, for each one that arrives while it is
 * open, shows a toast (top right, newest first) unless the user is looking at that very session.
 * Then one tab claims it: the claim winner plays the category's sound (when enabled) and, if it
 * is in the background, shows a system notification. A claimed notification is never pushed, so
 * a device rings once. Clicking a toast or system notification opens the session, Gateway >
 * Limits, or the Workers settings in the notification's workspace.
 *
 * Mounted once by the Window; renders the notifications Toaster.
 */
export function NotificationCenter({ activeChatId }: { activeChatId?: string }) {
  const trpc = useTRPC();
  const keyStatus = useKeyStatus();
  const { isAuthenticated } = useSignedIn();
  const navigate = useNavigate();
  const { setWorkspace, workspaces } = useWorkspace();
  const { data: notifications } = useQuery(
    trpc.notifications.recent.queryOptions(undefined, { enabled: isAuthenticated }),
  );
  const { data: preferences } = useQuery(
    trpc.notifications.preferences.queryOptions(undefined, { enabled: isAuthenticated }),
  );
  const { mutateAsync: claim } = useMutation(trpc.notifications.claim.mutationOptions());
  const { mutateAsync: subscribe } = useMutation(trpc.notifications.subscribe.mutationOptions());

  // Rows present at load are history; only rows that arrive afterwards notify.
  const known = useRef<Set<string> | null>(null);
  const displayed = useRef(new Set<string>());

  useEffect(() => {
    for (const id of displayed.current) toast.dismiss(id);
    displayed.current.clear();
  }, [keyStatus.state, keyStatus.state === "unlocked" ? keyStatus.userId : null]);

  function open(target: { path: string; workspace?: string; chat?: string }) {
    // Limit events belong to a workspace; Gateway pages show the current one.
    if (target.chat === undefined && target.workspace) {
      setWorkspace(target.workspace);
    }
    void navigate({ href: target.path });
  }

  // Read when a delayed claim settles or a click arrives, not when the notification arrived.
  const latest = useRef({ activeChatId, preferences, open, isAuthenticated, workspaces });
  useLayoutEffect(() => {
    latest.current = { activeChatId, preferences, open, isAuthenticated, workspaces };
  });

  useEffect(() => primeNotificationAudio(), []);

  // Signing in or out starts a new history.
  useEffect(() => {
    known.current = null;
  }, [isAuthenticated]);

  // Clicks on system notifications (shown here or pushed) arrive from the service worker.
  useEffect(() => {
    if (!isAuthenticated || !("serviceWorker" in navigator)) return;

    void notificationWorker();
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; path?: unknown; workspace?: unknown } | null;
      if (data?.type !== NOTIFICATION_OPEN_MESSAGE || typeof data.path !== "string") return;

      // Resolve against this origin so `//host` or absolute URLs never become a destination.
      let url: URL;
      try {
        url = new URL(data.path, window.location.origin);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      const path = `${url.pathname}${url.search}${url.hash}`;

      latest.current.open({
        path,
        ...(typeof data.workspace === "string" ? { workspace: data.workspace } : {}),
        ...(url.pathname.startsWith("/chat/") ? { chat: url.pathname.slice("/chat/".length) } : {}),
      });
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [isAuthenticated]);

  // A browser keeps its push subscription across sign-ins; re-register it for whoever is signed
  // in now, so pushes follow the current user (the server moves the endpoint).
  useEffect(() => {
    if (!isAuthenticated || notificationPermission() !== "granted") return;

    void currentPushSubscription().then((subscription) => {
      if (subscription) void subscribe(pushSubscriptionFields(subscription)).catch(() => {});
    });
  }, [isAuthenticated, subscribe]);

  useEffect(() => {
    if (!notifications) return;
    if (known.current === null) {
      known.current = new Set(notifications.map((notification) => notification.id));
      return;
    }

    const seen = known.current;
    const arrived = notifications.filter((notification) => !seen.has(notification.id)).reverse();
    for (const notification of arrived) {
      seen.add(notification.id);
      // Pushed while this tab was asleep or disconnected: the device already showed it.
      if (notification.pushed) continue;

      void openNotification(notification).then((content) => {
        if (!latest.current.isAuthenticated) return;
        const status = keyManager.getSnapshot();
        const canShow =
          status.state === "unlocked" &&
          status.userId === notification.userId &&
          status.keyId === notification.sealed?.keyId;
        let display = canShow && content ? { ...notification, ...content } : notification;
        if (
          status.state === "unlocked" &&
          status.userId === notification.userId &&
          (notification.category === "limits" || notification.category === "workers") &&
          notification.workspace
        ) {
          const workspace = latest.current.workspaces.find(
            (item) => item.id === notification.workspace,
          );
          if (workspace) {
            display = {
              ...display,
              body:
                display.body === "Workspace"
                  ? workspace.name
                  : `${workspace.name} · ${display.body}`,
            };
          }
        }
        if (!isViewing(notification, latest.current.activeChatId)) {
          displayed.current.add(notification.id);
          showNotificationToast(display, () => latest.current.open(notification));
        }
        if (notification.claimed) return;

        const delay = document.hasFocus() ? 0 : BACKGROUND_CLAIM_DELAY_MS;
        window.setTimeout(() => {
          void claim({ notification: notification.id })
            .then((won) => {
              if (!latest.current.isAuthenticated) return;
              const { activeChatId: chatId, preferences: current } = latest.current;
              if (!won || isViewing(notification, chatId)) return;
              if (current?.[notification.category].sound)
                playNotificationSound(notification.category);
              const isForeground = document.visibilityState === "visible" && document.hasFocus();
              if (!isForeground) {
                const now = keyManager.getSnapshot();
                const safe =
                  now.state === "unlocked" &&
                  now.userId === notification.userId &&
                  now.keyId === notification.sealed?.keyId
                    ? display
                    : notification;
                void showSystemNotification({ ...safe, id: notification.id }, () =>
                  latest.current.open(notification),
                );
              }
            })
            .catch(() => {
              // A failed claim leaves the notification to the push fallback.
            });
        }, delay);
      });
    }
  }, [notifications, claim]);

  return <NotificationToaster />;
}
