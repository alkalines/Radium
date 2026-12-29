import { type ReactNode, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { openTitle } from "@/lib/crypto/chat-content";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { useTRPC } from "@/lib/use-trpc";

/**
 * A chat a dashboard refers to: its title and link for someone who can open it, `fallback` for
 * anyone else and for a chat that was deleted since.
 */
export function ChatReference({
  chat,
  fallback,
}: {
  chat: { id: string; canOpen: boolean };
  fallback: ReactNode;
}) {
  const trpc = useTRPC();
  const isUnlocked = useKeyStatus().state === "unlocked";
  const { data, error } = useQuery(
    trpc.chats.get.queryOptions({ chatId: chat.id }, { enabled: chat.canOpen, retry: false }),
  );
  const [title, setTitle] = useState<string>();
  useEffect(() => {
    if (!isUnlocked || !data?.sealedTitle) {
      setTitle(undefined);
      return;
    }
    let isCurrent = true;
    openTitle(data.sealedTitle, {
      chatId: chat.id,
      workspaceId: data.workspace,
      e2eeId: data.e2eeId,
    }).then(
      (opened) => {
        if (isCurrent) setTitle(opened.title);
      },
      () => {
        if (isCurrent) setTitle(undefined);
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [chat.id, data, isUnlocked]);

  if (!chat.canOpen || error) return <>{fallback}</>;
  return (
    <Link
      to="/chat/$chatId"
      params={{ chatId: chat.id }}
      title={title}
      className="truncate underline-offset-4 hover:underline"
    >
      {title ?? (isUnlocked ? "Untitled session" : "Locked")}
    </Link>
  );
}
