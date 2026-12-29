import {
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  type StaticDataRouteOption,
  useNavigate,
  useParams,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import { AnimatePresence, Reorder } from "motion/react";
import {
  HouseIcon,
  LayoutDashboardIcon,
  PlusIcon,
  ServerIcon,
  SquarePenIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";

import { AgentStatus, type RunState } from "@/components/agentic/agent-status";
import { UserButton, type UserButtonLink } from "@/components/auth/user/user-button";
import { DashboardScreen } from "@/components/dashboards/dashboard-screen";
import { PlaygroundScreen } from "@/components/gateway/playground/playground-screen";
import { StripTab, TabEars, stripTabClassName } from "@/components/harness/strip-tab";
import { NotificationCenter } from "@/components/notifications/notification-center";
import { SessionProjectTile } from "@/components/session/run-target-picker";
import { AcpSessionScreen } from "@/components/session/acp/acp-session-screen";
import { SessionLoading } from "@/components/session/session-loading";
import { SessionScreen, type SessionTabHint } from "@/components/session/session-screen";
import { pruneTabStates, removeTabState } from "@/components/session/tab-state";
import { AdminLayout } from "@/components/admin/admin-layout";
import { SettingsLayout } from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { WorkspaceSwitcher } from "@/components/workspaces/workspace-switcher";
import { EncryptionNotice } from "@/components/auth/encryption-notice";
import { spring, transitions } from "@/lib/motion";
import { useSignedIn } from "@/lib/use-signed-in";
import { useTRPC } from "@/lib/use-trpc";
import { cn } from "@/lib/utils";
import { keyManager } from "@/lib/crypto/key-manager";
import {
  newTabId,
  playgroundTabId,
  readPersistedTabs,
  type SessionTab,
  writePersistedTabs,
  type PlaygroundStartIntent,
} from "./window-tabs";

const isWorkingRunState: Record<RunState, boolean> = {
  idle: false,
  queued: true,
  thinking: true,
  streaming: true,
  executing: true,
  awaiting: true,
  succeeded: false,
  failed: false,
  cancelled: false,
};

/** The User menu's Admin Dashboard entry, present only for instance admins. */
function adminUserButtonLinks(isInstanceAdmin: boolean): UserButtonLink[] {
  if (!isInstanceAdmin) return [];
  return [
    {
      label: "Admin Dashboard",
      href: "/admin",
      icon: <ServerIcon className="text-muted-foreground" />,
    },
  ];
}

/** Panel content for the sidebar screens: Settings and Admin wrap their routes in a layout. */
function ScreenPanel({
  screen,
  wide,
  backHref,
  children,
}: {
  screen: StaticDataRouteOption["screen"];
  wide: boolean;
  backHref: string;
  children: ReactNode;
}) {
  if (screen === "settings") {
    return (
      <SettingsLayout wide={wide} backHref={backHref}>
        {children}
      </SettingsLayout>
    );
  }
  if (screen === "admin") {
    return <AdminLayout backHref={backHref}>{children}</AdminLayout>;
  }
  return <>{children}</>;
}

/**
 * The harness Window (`docs/Interface_Design.md` §4): the 44px Tab strip and the one Panel.
 *
 * The URL decides which screen owns the Panel (route `staticData.screen`). Open session Tabs are
 * client state persisted in localStorage; the Window keeps every open Tab's `SessionScreen`
 * mounted so a stream keeps running while another Tab or screen is shown, and the chat routes
 * themselves render nothing. Opening a session is plain navigation: visiting `/chat/$chatId`
 * focuses its Tab or appends one, and `/chat` (with a `draft` id) is a `New session` draft.
 */
export function HarnessWindow({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const shell = useRouterState({
    select: (state) => state.matches.findLast((match) => match.staticData.shell)?.staticData.shell,
  });
  const screen = useRouterState({
    select: (state) =>
      state.matches.findLast((match) => match.staticData.screen)?.staticData.screen,
  });
  const isWideSettings = useRouterState({
    select: (state) => state.matches.some((match) => match.staticData.settingsWidth === "wide"),
  });
  const pageTitle = useRouterState({
    select: (state) =>
      state.matches.findLast((match) => match.staticData.pageTitle)?.staticData.pageTitle,
  });
  // Only a settled location: mid-navigation `location` already holds the destination while
  // `matches` (so `screen`) still describe the page being left.
  const settledHref = useRouterState({
    select: (state) => (state.status === "idle" ? state.location.href : undefined),
  });
  const params = useParams({ strict: false });
  // Merged search of the matched chat route: `draft`/`project` on `/chat`, fork targets on
  // `/chat/$chatId`.
  const search: {
    draft?: string;
    project?: string;
    dashboard?: string;
    model?: string;
    provider?: string;
    generation?: string;
  } = useSearch({ strict: false });

  // The User menu's Admin Dashboard entry, shown only to instance admins (the read answers
  // `false` for everyone else; the server enforces the grant on every `admin.*` procedure).
  const trpc = useTRPC();
  const { isAuthenticated } = useSignedIn();
  const { data: adminMe } = useQuery(
    trpc.admin.me.queryOptions(undefined, { enabled: isAuthenticated }),
  );
  const userButtonLinks = adminUserButtonLinks(adminMe?.isInstanceAdmin === true);

  const [tabs, setTabs] = useState<SessionTab[]>([]);
  const [isRestored, setIsRestored] = useState(false);
  const [runStates, setRunStates] = useState<Record<string, RunState>>({});
  const [contentTitles, setContentTitles] = useState<Record<string, string>>({});
  const [lastAppHref, setLastAppHref] = useState("/");
  useEffect(
    () =>
      keyManager.subscribe(() => {
        if (keyManager.getSnapshot().state !== "unlocked") {
          setContentTitles({});
        }
      }),
    [],
  );

  const isSessionScreen = screen === "session";
  const routeChatId = isSessionScreen ? params.chatId : undefined;
  const routeDraftId = isSessionScreen && !routeChatId ? search.draft : undefined;

  // The Tab the URL points at. It may not be in `tabs` yet (first render, a link from elsewhere);
  let activeTab: SessionTab | undefined;
  if (screen === "playground") {
    // The Playground is a singleton Tab: `/playground` always addresses the same workbench, so a
    // round trip through another Tab keeps its editor, response and Temporary state mounted.
    activeTab = tabs.find((tab) => tab.kind === "playground") ?? {
      id: playgroundTabId,
      kind: "playground",
    };
  } else if (screen === "dashboard" && params.id) {
    const dashboard = params.id;
    activeTab = tabs.find((tab) => tab.dashboard === dashboard) ?? {
      id: `dashboard-${dashboard}`,
      kind: "dashboard",
      dashboard,
    };
  } else if (routeChatId) {
    activeTab = tabs.find((tab) => tab.chatId === routeChatId) ?? {
      id: `chat-${routeChatId}`,
      chatId: routeChatId,
    };
  } else if (routeDraftId) {
    activeTab = tabs.find((tab) => tab.id === routeDraftId) ?? { id: routeDraftId };
  }
  const isActiveTabOpen = activeTab ? tabs.some((tab) => tab.id === activeTab.id) : true;
  const panelTabs = activeTab && !isActiveTabOpen ? [...tabs, activeTab] : tabs;

  // Restore after mount so server and client render the same initial markup. Per-Tab snapshots of
  // Tabs that no longer exist (closed elsewhere, an unreadable Tab list) are dropped here.
  useEffect(() => {
    const persisted = readPersistedTabs();
    const openTabIds = persisted.map((tab) => tab.id);
    if (activeTab) openTabIds.push(activeTab.id);
    pruneTabStates(openTabIds);

    setTabs((current) => [
      ...persisted,
      ...current.filter((tab) => !persisted.some((stored) => stored.id === tab.id)),
    ]);
    setIsRestored(true);
    // Mount-only: later Tab changes are persisted by the effect below; `activeTab` is read once.
  }, []);

  useEffect(() => {
    if (isRestored) writePersistedTabs(tabs);
  }, [tabs, isRestored]);

  useEffect(() => {
    if (!isRestored || !activeTab || isActiveTabOpen) return;
    const tab = activeTab;
    setTabs((current) =>
      current.some((item) => item.id === tab.id) ? current : [...current, tab],
    );
  }, [activeTab, isActiveTabOpen, isRestored]);

  // The Playground Tab keeps the run the URL names: opening a saved generation from Home
  // re-points it, and a plain `/playground` (New generation) clears it, so returning to the Tab
  // later reopens what the owner last chose instead of a blank workbench. A start intent (the
  // operation/Temporary picked while leaving a saved generation) survives the clear so the
  // remounted fresh workbench seeds from it; opening a saved generation drops any stale intent.
  useEffect(() => {
    if (!isRestored || screen !== "playground") return;
    setTabs((current) =>
      current.map((tab) => {
        if (tab.kind !== "playground") return tab;
        if (tab.generation === search.generation && !(search.generation && tab.playgroundStart))
          return tab;
        return {
          ...tab,
          generation: search.generation,
          playgroundStart: search.generation ? undefined : tab.playgroundStart,
        };
      }),
    );
  }, [isRestored, screen, search.generation]);

  const handlePlaygroundStart = useCallback((intent: PlaygroundStartIntent) => {
    setTabs((current) =>
      current.map((tab) => (tab.kind === "playground" ? { ...tab, playgroundStart: intent } : tab)),
    );
  }, []);

  // `/chat` without a draft id is a request for a new draft; give it an id so it is addressable.
  useEffect(() => {
    if (!isSessionScreen || routeChatId || routeDraftId) return;
    void navigate({ to: "/chat", search: { draft: newTabId() }, replace: true });
  }, [isSessionScreen, navigate, routeChatId, routeDraftId]);

  // `Back to app` in Settings returns to the previously focused Tab or Home (spec §4).
  useEffect(() => {
    if (settledHref && (screen === "home" || screen === "dashboard" || isSessionScreen)) {
      setLastAppHref(settledHref);
    }
  }, [settledHref, isSessionScreen, screen]);

  const activeTitle = plainTitle(
    activeTab ? (contentTitles[activeTab.id] ?? tabTitle(activeTab)) : pageTitle,
  );
  useEffect(() => {
    document.title = activeTitle ? `${activeTitle} · Radium` : "Radium";
  }, [activeTitle]);

  function openNewSession() {
    void navigate({ to: "/chat", search: { draft: newTabId() } });
  }

  function focusTab(tab: SessionTab) {
    void navigate(tabHref(tab));
  }

  const removeTab = useCallback((tabId: string) => {
    setTabs((current) => current.filter((tab) => tab.id !== tabId));
    setRunStates((current) => {
      const { [tabId]: _removed, ...rest } = current;
      return rest;
    });
    // A closed or unavailable Tab's draft text and choices must not outlive it.
    removeTabState(tabId);
  }, []);

  function closeTab(tabId: string) {
    if (activeTab?.id !== tabId) {
      removeTab(tabId);
      return;
    }

    // Spec §4: focus the right neighbor, else the left one, else Home. Remove the Tab only after
    // navigating away, or the URL would still point at it and re-open it.
    const index = tabs.findIndex((tab) => tab.id === tabId);
    const remaining = tabs.filter((tab) => tab.id !== tabId);
    const neighbor = remaining[index] ?? remaining[index - 1];
    const leave = neighbor ? navigate(tabHref(neighbor)) : navigate({ to: "/" });
    void leave.then(() => removeTab(tabId));
  }

  // The per-Tab callbacks below take the Tab id and keep one identity, so the memoized
  // `SessionScreen`s skip re-rendering on navigation unless their own props changed.
  // Callers report on every change; return the same state when nothing differs so a re-render
  // never feeds back into another report.
  const handleTabHint = useCallback((tabId: string, hint: SessionTabHint) => {
    setContentTitles((current) => {
      if (!hint.encrypted || hint.title === undefined || current[tabId] === hint.title) {
        return current;
      }
      return { ...current, [tabId]: hint.title };
    });
    setTabs((current) => {
      const tab = current.find((item) => item.id === tabId);
      if (!tab) return current;

      // A chat that is still loading reports no title or Project; keep the persisted hints.
      const title =
        hint.encrypted && hint.title !== undefined ? "Locked" : (hint.title ?? tab.title);
      let project = tab.project;
      if (hint.project !== undefined) project = hint.project ?? undefined;
      const isSameProject =
        tab.project?.name === project?.name &&
        tab.project?.color === project?.color &&
        tab.project?.icon === project?.icon;
      if (tab.title === title && isSameProject) return current;

      return current.map((item) => (item.id === tabId ? { ...item, title, project } : item));
    });
    setRunStates((current) =>
      current[tabId] === hint.runState ? current : { ...current, [tabId]: hint.runState },
    );
  }, []);

  const handleCreated = useCallback(
    (tabId: string, chatId: string) => {
      // Keep the Tab id so the same SessionScreen stays mounted while the URL moves to the chat.
      setTabs((current) => {
        if (!current.some((tab) => tab.id === tabId)) return [...current, { id: tabId, chatId }];
        return current.map((tab) => (tab.id === tabId ? { ...tab, chatId } : tab));
      });
      void navigate({ to: "/chat/$chatId", params: { chatId }, replace: true });
    },
    [navigate],
  );

  // Read at call time so `handleUnavailable` does not change identity on every navigation.
  const activeTabIdRef = useRef(activeTab?.id);
  useLayoutEffect(() => {
    activeTabIdRef.current = activeTab?.id;
  });
  const handleUnavailable = useCallback(
    (tabId: string) => {
      // A Tab whose session no longer exists or is no longer accessible is dropped (spec §4).
      if (activeTabIdRef.current === tabId) {
        void navigate({ to: "/" }).then(() => removeTab(tabId));
        return;
      }
      removeTab(tabId);
    },
    [navigate, removeTab],
  );

  if (shell === "bare") return children;

  // These screens are owned by a Tab, so they take the Tab id.
  const isTabScreen = isSessionScreen || screen === "playground" || screen === "dashboard";
  const activeTabId = isTabScreen ? activeTab?.id : undefined;
  const requestedSearch: typeof search = isSessionScreen ? search : {};

  return (
    <div
      data-slot="harness-window"
      className="flex h-svh flex-col overflow-hidden bg-chrome text-sm text-foreground"
    >
      {/* Home sits flush with the Panel's left edge so, when open, its side continues the Panel. */}
      <header className="flex h-11 shrink-0 items-end gap-1 pr-3 pl-2">
        <StripTab isActive={screen === "home"} flushStart className="px-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Home"
                aria-pressed={screen === "home"}
                className="hover:bg-transparent"
                onClick={() => void navigate({ to: "/" })}
              >
                <HouseIcon />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Home</TooltipContent>
          </Tooltip>
        </StripTab>

        {/*
          pl-2 keeps the first Tab's left ear inside the scroll container; the negative margin
          cancels it and the header gap, so Home sits one Tab gap (2px) from the first Tab.
          Tabs reorder by dragging along the strip; the order is the persisted Tab list.
        */}
        <Reorder.Group
          as="div"
          axis="x"
          values={panelTabs}
          onReorder={setTabs}
          layoutScroll
          role="tablist"
          aria-label="Open sessions"
          className="-ml-2.5 flex min-w-0 items-end gap-0.5 overflow-x-auto px-2 [scrollbar-width:none]"
        >
          <AnimatePresence mode="popLayout" initial={false}>
            {panelTabs.map((tab) => {
              const isActive = tab.id === activeTabId;
              const title = contentTitles[tab.id] ?? tabTitle(tab);

              return (
                <Reorder.Item
                  as="div"
                  key={tab.id}
                  value={tab}
                  initial={{ opacity: 0, scale: 0.98 }}
                  animate={{ opacity: 1, scale: 1, transition: spring.snap }}
                  exit={{ opacity: 0, scale: 0.98, transition: transitions.exit }}
                  transition={spring.snap}
                  className={cn(
                    stripTabClassName(isActive),
                    "group/tab w-56 min-w-28 shrink gap-1.5 pr-1.5 pl-3",
                    !isActive && "hover:bg-background/40 hover:text-muted-foreground",
                  )}
                >
                  {isActive ? <TabEars /> : null}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    title={title}
                    onClick={() => focusTab(tab)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px] font-medium outline-none after:absolute after:inset-0 after:rounded-t-[10px] focus-visible:after:ring-3 focus-visible:after:ring-ring/30"
                  >
                    <TabIcon tab={tab} runState={runStates[tab.id] ?? "idle"} />
                    <span className="truncate">{title}</span>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Close ${title}`}
                    className={cn(
                      "relative size-5 opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100",
                      isActive && "opacity-100",
                    )}
                    onClick={() => closeTab(tab.id)}
                  >
                    <XIcon />
                  </Button>
                </Reorder.Item>
              );
            })}
          </AnimatePresence>
        </Reorder.Group>

        <div className="flex h-9 shrink-0 items-center">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="New session"
                className="text-muted-foreground"
                onClick={openNewSession}
              >
                <PlusIcon />
              </Button>
            </TooltipTrigger>
            <TooltipContent>New session</TooltipContent>
          </Tooltip>
        </div>

        <div className="ml-auto flex h-9 min-w-0 shrink items-center pr-1">
          <EncryptionNotice />
          <WorkspaceSwitcher variant="chip" />
        </div>

        <div className="flex h-9 shrink-0 items-center pl-1">
          {/* Better Auth UI account menu: profile, Settings, theme, account switching, sign out. */}
          <UserButton
            links={userButtonLinks}
            size="icon"
            align="end"
            avatarClassName="size-6 text-[11px]"
          />
        </div>
      </header>

      {/* Screens switch instantly (spec §7.3); Tabs stay mounted so background runs keep going. */}
      {/* No border: the Panel and the active Tab share one surface, so the Tab reads as part of it. */}
      <main
        className={cn(
          "relative mx-2 mb-2 min-h-0 flex-1 overflow-hidden rounded-[10px] bg-background",
          screen === "home" && "rounded-tl-none",
        )}
      >
        <ScreenPanel screen={screen} wide={isWideSettings} backHref={lastAppHref}>
          {children}
        </ScreenPanel>

        {panelTabs.map((tab) => {
          const isActive = tab.id === activeTabId;

          return (
            <div key={tab.id} role="tabpanel" hidden={!isActive} className="h-full">
              {tab.kind === "playground" ? (
                // Keyed by generation so opening a saved run from Home reloads that run, while
                // ordinary navigation leaves the workbench's edits alone.
                <PlaygroundScreen
                  key={tab.generation ?? "new"}
                  generation={tab.generation}
                  startIntent={tab.playgroundStart}
                  onStartIntent={handlePlaygroundStart}
                />
              ) : null}
              {tab.kind === "dashboard" && tab.dashboard ? (
                <DashboardScreen
                  tabId={tab.id}
                  dashboardId={tab.dashboard}
                  isActive={isActive}
                  onTabHint={handleTabHint}
                  onUnavailable={handleUnavailable}
                />
              ) : null}
              {tab.kind === undefined ? (
                <SessionTabScreen
                  tabId={tab.id}
                  chatId={tab.chatId}
                  isActive={isActive}
                  requestedModel={isActive ? requestedSearch.model : undefined}
                  requestedProvider={isActive ? requestedSearch.provider : undefined}
                  requestedProject={isActive ? requestedSearch.project : undefined}
                  requestedDashboard={isActive ? requestedSearch.dashboard : undefined}
                  onTabHint={handleTabHint}
                  onCreated={handleCreated}
                  onUnavailable={handleUnavailable}
                />
              ) : null}
            </div>
          );
        })}
      </main>

      <NotificationCenter activeChatId={activeTabId ? activeTab?.chatId : undefined} />
    </div>
  );
}

/**
 * One Tab's screen. A chat bound to an ACP agent session (`chats.get` `agent`) renders
 * `AcpSessionScreen`; everything else, including every draft, renders `SessionScreen`. A draft
 * that starts an agent Session hands its first prompt over (`onAcpCreated`) so the new screen
 * shows it until the agent's content arrives. Both screens share the `chats.get` cache entry.
 */
const SessionTabScreen = memo(function SessionTabScreen(props: {
  tabId: string;
  chatId: string | undefined;
  isActive: boolean;
  requestedModel?: string;
  requestedProvider?: string;
  requestedProject?: string;
  requestedDashboard?: string;
  onTabHint: (tabId: string, hint: SessionTabHint) => void;
  onCreated: (tabId: string, chatId: string) => void;
  onUnavailable: (tabId: string) => void;
}) {
  const { tabId, chatId, onCreated } = props;
  const trpc = useTRPC();
  const { data: chat, isPending } = useQuery(
    trpc.chats.get.queryOptions({ chatId: chatId ?? "" }, { enabled: chatId !== undefined }),
  );
  const [handoff, setHandoff] = useState<{ chatId: string; prompt?: string }>();
  const startedAsDraft = useRef(chatId === undefined);
  const handleAcpCreated = useCallback(
    (createdChatId: string, prompt?: string) => {
      setHandoff({ chatId: createdChatId, prompt });
      onCreated(tabId, createdChatId);
    },
    [onCreated, tabId],
  );

  if (chatId && (chat?.agent || handoff?.chatId === chatId)) {
    return (
      <AcpSessionScreen
        tabId={tabId}
        chatId={chatId}
        isActive={props.isActive}
        pendingPrompt={handoff?.chatId === chatId ? handoff.prompt : undefined}
        onTabHint={props.onTabHint}
        onUnavailable={props.onUnavailable}
      />
    );
  }
  // A failed read falls through: the built-in screen reports the unavailable chat to the Window.
  if (chatId && isPending && !startedAsDraft.current) {
    return (
      // The offset is the Session controls row, so the placeholder stays put when the screen mounts.
      <div className="flex h-full flex-col pt-11">
        <SessionLoading />
      </div>
    );
  }
  return <SessionScreen {...props} onAcpCreated={handleAcpCreated} />;
});

/**
 * The URL that focuses a Tab. The Playground carries its own generation so focusing its Tab never
 * resets the workbench it holds.
 */
function tabHref(tab: SessionTab) {
  if (tab.kind === "dashboard" && tab.dashboard) {
    return { to: "/dashboards/$id", params: { id: tab.dashboard } } as const;
  }
  if (tab.kind === "playground") {
    return { to: "/playground", search: { generation: tab.generation } } as const;
  }
  if (tab.chatId) return { to: "/chat/$chatId", params: { chatId: tab.chatId } } as const;
  return { to: "/chat", search: { draft: tab.id } } as const;
}

function tabTitle(tab: SessionTab) {
  if (tab.kind === "playground") return "Playground";
  if (tab.kind === "dashboard") return tab.title ?? "Dashboard";
  if (tab.title) return tab.title;
  return tab.chatId ? "Untitled session" : "New session";
}

/**
 * Emoji (with their joiners, variation selectors, and flag tags) and private-use icon glyphs, such
 * as the Nerd Font icons some agents put in titles, which the browser Tab strip shows as `?`.
 */
const titleSymbols =
  /[\p{Co}\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f\u20e3\u{e0020}-\u{e007f}]/gu;

function plainTitle(title: string | undefined) {
  return title?.replace(titleSymbols, "").replace(/\s+/g, " ").trim();
}

/**
 * A working Tab shows its RunState; otherwise it shows its Project tile, or the new-session icon
 * without a Project (spec §2).
 */
function TabIcon({ tab, runState }: { tab: SessionTab; runState: RunState }) {
  if (tab.kind === "playground") return <TerminalIcon className="size-3.5 shrink-0" />;
  if (tab.kind === "dashboard") return <LayoutDashboardIcon className="size-3.5 shrink-0" />;
  if (isWorkingRunState[runState]) {
    return <AgentStatus state={runState} hideLabel className="w-4 justify-center" />;
  }
  if (tab.project) return <SessionProjectTile project={tab.project} />;

  return <SquarePenIcon className="size-3.5 shrink-0" />;
}
