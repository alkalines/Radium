import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BoxesIcon,
  DatabaseIcon,
  ListChecksIcon,
  ScrollTextIcon,
  SearchIcon,
  UserRoundIcon,
} from "lucide-react";
import { toast } from "sonner";

import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { PageHeader } from "@/components/harness/page-header";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { useSignedIn } from "@/lib/use-signed-in";

type AdminOutputs = RouterOutputs["admin"];
type Health = AdminOutputs["health"];
type AdminRow = AdminOutputs["admins"]["list"][number];
type UserRow = AdminOutputs["users"]["list"]["users"][number];
type WorkspaceRow = AdminOutputs["workspaces"]["list"]["workspaces"][number];
type JobsOverview = AdminOutputs["jobs"]["overview"];
type StorageOverview = AdminOutputs["storage"]["overview"];
type AuditRow = AdminOutputs["audit"]["list"]["events"][number];

// Short lists read at a glance; a search field only earns its space on longer lists (Models parity).
const searchThreshold = 8;
const topStorageRows = 20;

function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${units[unit]}`;
}

function formatDate(epochMs: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(epochMs));
}

function formatDateTime(epochMs: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(epochMs));
}

/** Mono machine text (ids, job types, audit actions): the one place mono is for identifiers. */
function MonoId({ children }: { children: string }) {
  return <span className="font-mono text-xs">{children}</span>;
}

function LoadingRows() {
  return (
    <>
      {[0, 1, 2].map((index) => (
        <RowBlock key={index}>
          <Skeleton className="h-4 w-40 max-w-full" />
        </RowBlock>
      ))}
    </>
  );
}

/** Pending → skeletons, empty → one muted note, otherwise the section rows. */
function SectionRows({
  isPending,
  isEmpty,
  emptyText,
  children,
}: {
  isPending: boolean;
  isEmpty: boolean;
  emptyText: string;
  children: ReactNode;
}) {
  if (isPending) return <LoadingRows />;
  if (isEmpty) {
    return (
      <RowBlock>
        <p className="text-sm text-muted-foreground">{emptyText}</p>
      </RowBlock>
    );
  }
  return <>{children}</>;
}

function LoadMoreRow({
  hasNextPage,
  isFetching,
  onLoadMore,
}: {
  hasNextPage: boolean;
  isFetching: boolean;
  onLoadMore: () => void;
}) {
  if (!hasNextPage) return null;
  return (
    <RowBlock>
      <Button variant="outline" size="sm" disabled={isFetching} onClick={onLoadMore}>
        Load more
      </Button>
    </RowBlock>
  );
}

function StatusSection({ isPending, health }: { isPending: boolean; health: Health | undefined }) {
  return (
    <GroupList title="Status" description="Server health and instance totals.">
      <SectionRows isPending={isPending} isEmpty={health === undefined} emptyText="No status yet.">
        <Row
          title="Server"
          tag={health?.status === "ok" ? "Ok" : "Degraded"}
          description={
            health
              ? `Postgres ${health.postgres ? "reachable" : "unreachable"} · Valkey ${health.valkey ? "reachable" : "unreachable"}`
              : undefined
          }
        />
        <Row title="User accounts">
          <span className="font-mono text-sm">{health?.userCount ?? 0}</span>
        </Row>
        <Row title="Workspaces">
          <span className="font-mono text-sm">{health?.workspaceCount ?? 0}</span>
        </Row>
        <Row title="Instance admins">
          <span className="font-mono text-sm">{health?.adminCount ?? 0}</span>
        </Row>
      </SectionRows>
    </GroupList>
  );
}

function AdminsSection({
  isPending,
  admins,
  busy,
  onRevoke,
}: {
  isPending: boolean;
  admins: AdminRow[] | undefined;
  busy: boolean;
  onRevoke: (userId: string) => void;
}) {
  return (
    <GroupList
      title="Instance admins"
      description="Who holds the grant and who gave it. Revoking the last admin is refused."
    >
      <SectionRows
        isPending={isPending}
        isEmpty={(admins ?? []).length === 0}
        emptyText="No instance admins."
      >
        {(admins ?? []).map((row) => (
          <Row
            key={row.userId}
            icon={UserRoundIcon}
            title={row.name}
            tag="Admin"
            description={`${row.email} · granted by ${row.grantedByEmail ?? "operator CLI"} · ${formatDate(row.createdAt)}`}
          >
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onRevoke(row.userId)}
            >
              Revoke admin
            </Button>
          </Row>
        ))}
      </SectionRows>
    </GroupList>
  );
}

/** Permissions page: the grant list with revoke controls, plus granting to a loaded user. */
function PermissionsSection({
  isPending,
  admins,
  users,
  busy,
  onGrant,
  onRevoke,
}: {
  isPending: boolean;
  admins: AdminRow[] | undefined;
  users: UserRow[];
  busy: boolean;
  onGrant: (userId: string) => void;
  onRevoke: (userId: string) => void;
}) {
  const [selectedUserId, setSelectedUserId] = useState("");
  const adminIds = new Set((admins ?? []).map((row) => row.userId));
  const candidates = users.filter((row) => !adminIds.has(row.id));

  return (
    <>
      <AdminsSection isPending={isPending} admins={admins} busy={busy} onRevoke={onRevoke} />
      <GroupList
        title="Grant instance admin"
        description="Choose a user to grant the instance-admin role. The grant is audit-recorded."
      >
        <Row
          icon={UserRoundIcon}
          title="User"
          description={
            candidates.length === 0
              ? "No loaded user is available to grant."
              : "Users who already hold the grant are not listed."
          }
        >
          <Select
            value={selectedUserId}
            onValueChange={setSelectedUserId}
            disabled={isPending || candidates.length === 0}
          >
            <SelectTrigger size="sm" className="w-56" aria-label="User to grant admin">
              <SelectValue placeholder={isPending ? "Loading users…" : "Select a user"} />
            </SelectTrigger>
            <SelectContent>
              {candidates.map((row) => (
                <SelectItem key={row.id} value={row.id}>
                  {row.name} ({row.email})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || selectedUserId === ""}
            onClick={() => {
              onGrant(selectedUserId);
              setSelectedUserId("");
            }}
          >
            Grant admin
          </Button>
        </Row>
      </GroupList>
    </>
  );
}

function UsersSection({
  isPending,
  users,
  adminIds,
  busy,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  onGrant,
  onRevoke,
  onRevokeSessions,
}: {
  isPending: boolean;
  users: UserRow[];
  adminIds: Set<string>;
  busy: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
  onGrant: (userId: string) => void;
  onRevoke: (userId: string) => void;
  onRevokeSessions: (userId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();
  const visible =
    normalizedQuery === ""
      ? users
      : users.filter((row) =>
          [row.name, row.email].some((text) => text.toLowerCase().includes(normalizedQuery)),
        );

  return (
    <>
      {users.length > searchThreshold ? (
        <InputGroup className="h-8 rounded-xl">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={query}
            placeholder="Search users"
            aria-label="Search users"
            onChange={(event) => setQuery(event.target.value)}
          />
        </InputGroup>
      ) : null}

      <GroupList
        title="Users"
        description="Account metadata and counts only. Granting admin or revoking sessions is audit-recorded."
      >
        <SectionRows
          isPending={isPending}
          isEmpty={visible.length === 0}
          emptyText="No matching users."
        >
          {visible.map((row) => {
            const isGrantAdmin = adminIds.has(row.id);
            return (
              <Row
                key={row.id}
                icon={UserRoundIcon}
                title={row.name}
                tag={isGrantAdmin ? "Admin" : undefined}
                description={`${row.email} · joined ${formatDate(row.createdAt)} · ${row.ownedWorkspaceCount} owned · ${row.memberWorkspaceCount} memberships · ${row.sessionCount} sessions`}
              >
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button variant="outline" size="sm" disabled={busy}>
                      Sign out
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Revoke all sessions?</AlertDialogTitle>
                      <AlertDialogDescription>
                        {row.name} ({row.email}) is signed out everywhere immediately and must sign
                        in again. This is recorded in the audit log.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction onClick={() => onRevokeSessions(row.id)}>
                        Revoke sessions
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
                {isGrantAdmin ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => onRevoke(row.id)}
                  >
                    Revoke admin
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => onGrant(row.id)}
                  >
                    Make admin
                  </Button>
                )}
              </Row>
            );
          })}
        </SectionRows>
        <LoadMoreRow
          hasNextPage={hasNextPage}
          isFetching={isFetchingNextPage}
          onLoadMore={onLoadMore}
        />
      </GroupList>
    </>
  );
}

function WorkspacesSection({
  isPending,
  workspaces,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
}: {
  isPending: boolean;
  workspaces: WorkspaceRow[];
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
}) {
  return (
    <GroupList
      title="Workspaces"
      description="Ids, owners, and counts only — workspace names and settings stay sealed to their members."
    >
      <SectionRows
        isPending={isPending}
        isEmpty={workspaces.length === 0}
        emptyText="No workspaces."
      >
        {workspaces.map((row) => (
          <Row
            key={row.id}
            icon={BoxesIcon}
            title={<MonoId>{row.id}</MonoId>}
            tag={row.archivedAt !== null ? "Archived" : undefined}
            description={`${row.ownerEmail ?? row.ownerId} · ${row.memberCount} members · ${row.chatCount} chats · ${row.fileCount} files · ${formatBytes(row.storageBytes)} · created ${formatDate(row.createdAt)}`}
          />
        ))}
      </SectionRows>
      <LoadMoreRow
        hasNextPage={hasNextPage}
        isFetching={isFetchingNextPage}
        onLoadMore={onLoadMore}
      />
    </GroupList>
  );
}

function JobsSection({
  isPending,
  overview,
}: {
  isPending: boolean;
  overview: JobsOverview | undefined;
}) {
  const stateRows: [string, number][] = [
    ["Queued", overview?.totals.queued ?? 0],
    ["Running", overview?.totals.running ?? 0],
    ["Done", overview?.totals.done ?? 0],
    ["Dead", overview?.totals.dead ?? 0],
  ];

  return (
    <>
      <GroupList
        title="Jobs"
        description="Outbox counts by state. Payloads and error text are never shown."
      >
        <SectionRows
          isPending={isPending}
          isEmpty={overview === undefined}
          emptyText="No job data yet."
        >
          {stateRows.map(([label, count]) => (
            <Row key={label} icon={ListChecksIcon} title={label}>
              <span className="font-mono text-sm">{count}</span>
            </Row>
          ))}
          <Row
            title="Oldest queued job"
            description={
              overview?.oldestQueuedAt
                ? `waiting since ${formatDateTime(overview.oldestQueuedAt)}`
                : "nothing waiting"
            }
          />
        </SectionRows>
      </GroupList>

      {(overview?.recentDead.length ?? 0) > 0 ? (
        <GroupList title="Dead jobs" description="Latest dead-letter rows, without payloads.">
          {(overview?.recentDead ?? []).map((row) => (
            <Row
              key={row.id}
              icon={ListChecksIcon}
              title={<MonoId>{row.type}</MonoId>}
              description={`attempts ${row.attempts}/${row.maxAttempts} · created ${formatDate(row.createdAt)}${row.finishedAt ? ` · finished ${formatDate(row.finishedAt)}` : ""}`}
            />
          ))}
        </GroupList>
      ) : null}
    </>
  );
}

function StorageSection({
  isPending,
  storage,
}: {
  isPending: boolean;
  storage: StorageOverview | undefined;
}) {
  const byWorkspace = storage?.byWorkspace ?? [];
  const byUser = storage?.byUser ?? [];

  return (
    <>
      <GroupList title="Storage" description="Stored envelope sizes from file metadata.">
        <SectionRows
          isPending={isPending}
          isEmpty={storage === undefined}
          emptyText="No storage data yet."
        >
          <Row icon={DatabaseIcon} title="Total files">
            <span className="font-mono text-sm">{storage?.totalFiles ?? 0}</span>
          </Row>
          <Row title="Total stored">
            <span className="font-mono text-sm">{formatBytes(storage?.totalBytes ?? 0)}</span>
          </Row>
        </SectionRows>
      </GroupList>

      {byWorkspace.length > 0 ? (
        <GroupList title="Storage by workspace" description="Largest first.">
          {byWorkspace.slice(0, topStorageRows).map((row) => (
            <Row
              key={row.workspaceId}
              icon={BoxesIcon}
              title={<MonoId>{row.workspaceId}</MonoId>}
              description={`${row.fileCount} files`}
            >
              <span className="font-mono text-sm">{formatBytes(row.bytes)}</span>
            </Row>
          ))}
          {byWorkspace.length > topStorageRows ? (
            <RowBlock>
              <p className="text-sm text-muted-foreground">
                Showing the {topStorageRows} largest workspaces.
              </p>
            </RowBlock>
          ) : null}
        </GroupList>
      ) : null}

      {byUser.length > 0 ? (
        <GroupList title="Storage by user" description="Largest first.">
          {byUser.slice(0, topStorageRows).map((row) => (
            <Row
              key={row.userId}
              icon={UserRoundIcon}
              title={row.email ?? row.userId}
              description={`${row.fileCount} files`}
            >
              <span className="font-mono text-sm">{formatBytes(row.bytes)}</span>
            </Row>
          ))}
          {byUser.length > topStorageRows ? (
            <RowBlock>
              <p className="text-sm text-muted-foreground">
                Showing the {topStorageRows} largest uploaders.
              </p>
            </RowBlock>
          ) : null}
        </GroupList>
      ) : null}
    </>
  );
}

function AuditSection({
  isPending,
  events,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
}: {
  isPending: boolean;
  events: AuditRow[];
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
}) {
  return (
    <GroupList
      title="Audit log"
      description="Grants, revokes, and forced sign-outs, newest first. Append-only."
    >
      <SectionRows
        isPending={isPending}
        isEmpty={events.length === 0}
        emptyText="No audit events yet."
      >
        {events.map((row) => (
          <Row
            key={row.id}
            icon={ScrollTextIcon}
            title={<MonoId>{row.action}</MonoId>}
            tag={row.source === "cli" ? "CLI" : "Admin UI"}
            description={`${row.actorEmail ?? row.actorId ?? "operator CLI"} · ${row.targetType} ${row.targetId} · ${formatDateTime(row.createdAt)}`}
          />
        ))}
      </SectionRows>
      <LoadMoreRow
        hasNextPage={hasNextPage}
        isFetching={isFetchingNextPage}
        onLoadMore={onLoadMore}
      />
    </GroupList>
  );
}

/** Admin pages, one per `/admin/*` route (see `app/admin/`). */
export type AdminSectionId =
  | "overview"
  | "users"
  | "workspaces"
  | "permissions"
  | "jobs"
  | "storage"
  | "audit-logs";

const sectionMeta: Record<AdminSectionId, { title: string; description: string }> = {
  overview: {
    title: "Overview",
    description: "Server health and instance totals for this deployment.",
  },
  users: {
    title: "Users",
    description:
      "Accounts on this instance. Metadata and counts only — grant, revoke, and sign-out actions are audit-recorded.",
  },
  workspaces: {
    title: "Workspaces",
    description:
      "Every workspace on this instance, as metadata and counts only. Names and settings stay sealed to their members.",
  },
  permissions: {
    title: "Permissions",
    description:
      "Instance-admin grants: who holds the grant, and grant or revoke it. Every change is audit-recorded.",
  },
  jobs: {
    title: "Jobs",
    description: "Background job outbox health by state. Payloads and error text are never shown.",
  },
  storage: {
    title: "Storage",
    description: "Stored file sizes by workspace and user, from file metadata only.",
  },
  "audit-logs": {
    title: "Audit Logs",
    description:
      "Every grant, revoke, and forced sign-out on this instance, newest first. Append-only.",
  },
};

function AdminSectionContent({
  section,
  health,
  healthPending,
  admins,
  adminsPending,
  users,
  usersPending,
  usersHasNextPage,
  usersFetchingNextPage,
  onLoadMoreUsers,
  workspaces,
  workspacesPending,
  workspacesHasNextPage,
  workspacesFetchingNextPage,
  onLoadMoreWorkspaces,
  overview,
  jobsPending,
  storage,
  storagePending,
  events,
  auditPending,
  auditHasNextPage,
  auditFetchingNextPage,
  onLoadMoreAudit,
  adminIds,
  busy,
  onGrant,
  onRevoke,
  onRevokeSessions,
}: {
  section: AdminSectionId;
  health: Health | undefined;
  healthPending: boolean;
  admins: AdminRow[] | undefined;
  adminsPending: boolean;
  users: UserRow[];
  usersPending: boolean;
  usersHasNextPage: boolean;
  usersFetchingNextPage: boolean;
  onLoadMoreUsers: () => void;
  workspaces: WorkspaceRow[];
  workspacesPending: boolean;
  workspacesHasNextPage: boolean;
  workspacesFetchingNextPage: boolean;
  onLoadMoreWorkspaces: () => void;
  overview: JobsOverview | undefined;
  jobsPending: boolean;
  storage: StorageOverview | undefined;
  storagePending: boolean;
  events: AuditRow[];
  auditPending: boolean;
  auditHasNextPage: boolean;
  auditFetchingNextPage: boolean;
  onLoadMoreAudit: () => void;
  adminIds: Set<string>;
  busy: boolean;
  onGrant: (userId: string) => void;
  onRevoke: (userId: string) => void;
  onRevokeSessions: (userId: string) => void;
}) {
  if (section === "overview") {
    return <StatusSection isPending={healthPending} health={health} />;
  }
  if (section === "users") {
    return (
      <UsersSection
        isPending={usersPending}
        users={users}
        adminIds={adminIds}
        busy={busy}
        hasNextPage={usersHasNextPage}
        isFetchingNextPage={usersFetchingNextPage}
        onLoadMore={onLoadMoreUsers}
        onGrant={onGrant}
        onRevoke={onRevoke}
        onRevokeSessions={onRevokeSessions}
      />
    );
  }
  if (section === "workspaces") {
    return (
      <WorkspacesSection
        isPending={workspacesPending}
        workspaces={workspaces}
        hasNextPage={workspacesHasNextPage}
        isFetchingNextPage={workspacesFetchingNextPage}
        onLoadMore={onLoadMoreWorkspaces}
      />
    );
  }
  if (section === "permissions") {
    return (
      <PermissionsSection
        isPending={adminsPending || usersPending}
        admins={admins}
        users={users}
        busy={busy}
        onGrant={onGrant}
        onRevoke={onRevoke}
      />
    );
  }
  if (section === "jobs") {
    return <JobsSection isPending={jobsPending} overview={overview} />;
  }
  if (section === "storage") {
    return <StorageSection isPending={storagePending} storage={storage} />;
  }
  return (
    <AuditSection
      isPending={auditPending}
      events={events}
      hasNextPage={auditHasNextPage}
      isFetchingNextPage={auditFetchingNextPage}
      onLoadMore={onLoadMoreAudit}
    />
  );
}

/**
 * The visited section's queries (all gated on the admin grant). Only the section on screen
 * fetches: Overview reads health, Users and Permissions both read users + admins, and every
 * other section reads exactly its own list/overview.
 */
function useAdminSectionQueries(section: AdminSectionId, isAdmin: boolean) {
  const trpc = useTRPC();
  const needsUsers = section === "users" || section === "permissions";

  const health = useQuery(
    trpc.admin.health.queryOptions(undefined, {
      enabled: isAdmin && section === "overview",
    }),
  );
  const admins = useQuery(
    trpc.admin.admins.list.queryOptions(undefined, { enabled: isAdmin && needsUsers }),
  );
  const users = useInfiniteQuery(
    trpc.admin.users.list.infiniteQueryOptions(
      { limit: 100 },
      {
        enabled: isAdmin && needsUsers,
        getNextPageParam: (page) => page.nextCursor ?? undefined,
      },
    ),
  );
  const workspaceList = useInfiniteQuery(
    trpc.admin.workspaces.list.infiniteQueryOptions(
      { limit: 100 },
      {
        enabled: isAdmin && section === "workspaces",
        getNextPageParam: (page) => page.nextCursor ?? undefined,
      },
    ),
  );
  const jobs = useQuery(
    trpc.admin.jobs.overview.queryOptions(undefined, {
      enabled: isAdmin && section === "jobs",
    }),
  );
  const storage = useQuery(
    trpc.admin.storage.overview.queryOptions(undefined, {
      enabled: isAdmin && section === "storage",
    }),
  );
  const audit = useInfiniteQuery(
    trpc.admin.audit.list.infiniteQueryOptions(
      { limit: 100 },
      {
        enabled: isAdmin && section === "audit-logs",
        getNextPageParam: (page) => page.nextCursor ?? undefined,
      },
    ),
  );

  return { health, admins, users, workspaceList, jobs, storage, audit };
}

/**
 * Admin screen page (`/admin/*`): deployment-wide administration for instance admins, one
 * section per route. Every section shows account/workspace metadata and aggregates only —
 * sealed names and content, credentials, workspace settings, and telemetry never appear (see
 * `specs/instance-admin`). The server enforces the grant on every procedure; the `admin.me`
 * read only gates rendering (and keeps non-admin sessions from firing refused queries).
 * Actions: grant/revoke admin and revoke a user's sessions, each audit-recorded server-side
 * with the admin as actor. Only the visited section's queries run.
 */
export function InstanceAdminPanel({ section }: { section: AdminSectionId }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { isAuthenticated } = useSignedIn();

  const me = useQuery(trpc.admin.me.queryOptions(undefined, { enabled: isAuthenticated }));
  const isAdmin = me.data?.isInstanceAdmin === true;

  const { health, admins, users, workspaceList, jobs, storage, audit } = useAdminSectionQueries(
    section,
    isAdmin,
  );

  const refresh = () => queryClient.invalidateQueries(trpc.admin.pathFilter());
  const onError = (error: Error) =>
    toast.error(error instanceof Error ? error.message : "The action failed.");
  const grantMutation = useMutation(
    trpc.admin.admins.grant.mutationOptions({ onSuccess: refresh, onError }),
  );
  const revokeMutation = useMutation(
    trpc.admin.admins.revoke.mutationOptions({ onSuccess: refresh, onError }),
  );
  const revokeSessionsMutation = useMutation(
    trpc.admin.users.revokeSessions.mutationOptions({
      onSuccess: () => {
        refresh();
        toast.success("Sessions revoked");
      },
      onError,
    }),
  );
  const busy =
    grantMutation.isPending || revokeMutation.isPending || revokeSessionsMutation.isPending;

  const allUsers = users.data?.pages.flatMap((page) => page.users) ?? [];
  const allWorkspaces = workspaceList.data?.pages.flatMap((page) => page.workspaces) ?? [];
  const allEvents = audit.data?.pages.flatMap((page) => page.events) ?? [];
  const adminIds = new Set((admins.data ?? []).map((row) => row.userId));

  const meta = sectionMeta[section];

  return (
    <>
      <PageHeader title={meta.title} description={meta.description} />

      {me.isPending ? (
        <GroupList title={meta.title}>
          <LoadingRows />
        </GroupList>
      ) : null}

      {me.data !== undefined && !isAdmin ? (
        <GroupList title={meta.title}>
          <RowBlock>
            <p className="text-sm text-muted-foreground">
              Instance administration is restricted to instance admins. Your account does not hold
              an instance-admin grant.
            </p>
          </RowBlock>
        </GroupList>
      ) : null}

      {isAdmin ? (
        <AdminSectionContent
          section={section}
          health={health.data}
          healthPending={health.isPending}
          admins={admins.data}
          adminsPending={admins.isPending}
          users={allUsers}
          usersPending={users.isPending}
          usersHasNextPage={users.hasNextPage}
          usersFetchingNextPage={users.isFetchingNextPage}
          onLoadMoreUsers={() => void users.fetchNextPage()}
          workspaces={allWorkspaces}
          workspacesPending={workspaceList.isPending}
          workspacesHasNextPage={workspaceList.hasNextPage}
          workspacesFetchingNextPage={workspaceList.isFetchingNextPage}
          onLoadMoreWorkspaces={() => void workspaceList.fetchNextPage()}
          overview={jobs.data}
          jobsPending={jobs.isPending}
          storage={storage.data}
          storagePending={storage.isPending}
          events={allEvents}
          auditPending={audit.isPending}
          auditHasNextPage={audit.hasNextPage}
          auditFetchingNextPage={audit.isFetchingNextPage}
          onLoadMoreAudit={() => void audit.fetchNextPage()}
          adminIds={adminIds}
          busy={busy}
          onGrant={(userId) => grantMutation.mutate({ userId })}
          onRevoke={(userId) => revokeMutation.mutate({ userId })}
          onRevokeSessions={(userId) => revokeSessionsMutation.mutate({ userId })}
        />
      ) : null}
    </>
  );
}
