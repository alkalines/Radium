import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  type DashboardDraft,
  type DashboardEdit,
  dashboardMetadataSchema,
} from "contracts/chatroom/dashboards";
import { LayoutDashboardIcon } from "lucide-react";
import { toast } from "sonner";

import { Tag } from "@/components/harness/group-list";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  useWorkspacePeople,
  type WorkspacePerson,
} from "@/components/workspaces/use-workspace-people";
import { createDashboard } from "@/lib/crypto/dashboard-keys";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { useTRPC } from "@/lib/use-trpc";
import { AudiencePicker, type DashboardAudience } from "./audience-picker";

/** The chat whose replies are shown, for saving their dashboard drafts. Absent in agent Sessions. */
export const DashboardChat = createContext<{ chatId: string; workspace: string } | undefined>(
  undefined,
);

/** The dashboards a finished reply drafted or edited, as cards under its text. */
export function DashboardCards({ metadata }: { metadata: unknown }) {
  const chat = useContext(DashboardChat);
  const dashboards = useMemo(() => dashboardMetadataSchema.safeParse(metadata).data, [metadata]);
  if (!chat || !dashboards) return null;
  const { dashboardDrafts = [], dashboardEdits = [] } = dashboards;
  return (
    <>
      {dashboardDrafts.map((draft) => (
        <DraftCard key={draft.id} draft={draft} {...chat} />
      ))}
      {dashboardEdits.map((edit) => (
        <EditCard key={edit.dashboard} edit={edit} />
      ))}
    </>
  );
}

function DraftCard({
  draft,
  chatId,
  workspace,
}: {
  draft: DashboardDraft;
  chatId: string;
  workspace: string;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const keyStatus = useKeyStatus();
  const people = useWorkspacePeople(workspace);
  const [audience, setAudience] = useState<DashboardAudience>({ scope: "personal", members: [] });
  const [isSaving, setIsSaving] = useState(false);
  const { data: saved } = useQuery({
    ...trpc.dashboards.list.queryOptions({ workspace }),
    select: (rows) => rows.find((row) => row.draft === draft.id)?.id ?? null,
  });

  async function save() {
    setIsSaving(true);
    try {
      await createDashboard({
        workspace,
        chatId,
        draftId: draft.id,
        ...audience,
        content: { title: draft.title, program: draft.program },
      });
      await queryClient.invalidateQueries(trpc.dashboards.list.queryFilter({ workspace }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save the dashboard.");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <DraftCardView
      draft={draft}
      saved={saved}
      audience={audience}
      people={people}
      isSaving={isSaving}
      isUnlocked={keyStatus.state === "unlocked"}
      onAudienceChange={setAudience}
      onSave={() => void save()}
    />
  );
}

/** One draft. `saved` is the reader's dashboard made from it, `undefined` while that loads. */
export function DraftCardView({
  draft,
  saved,
  audience,
  people,
  isSaving,
  isUnlocked,
  onAudienceChange,
  onSave,
}: {
  draft: DashboardDraft;
  saved: string | null | undefined;
  audience: DashboardAudience;
  people: readonly WorkspacePerson[];
  isSaving: boolean;
  isUnlocked: boolean;
  onAudienceChange: (audience: DashboardAudience) => void;
  onSave: () => void;
}) {
  if (saved) {
    return (
      <Card title={draft.title} detail="Saved dashboard">
        <OpenDashboard id={saved} />
      </Card>
    );
  }
  const sources =
    draft.sources.length > 0 ? (
      <span className="flex flex-wrap gap-1">
        {draft.sources.map((source) => (
          <Tag key={source} className="font-mono">
            {source}
          </Tag>
        ))}
      </span>
    ) : (
      "No live data"
    );
  return (
    <Card title={draft.title} detail={sources}>
      {isUnlocked ? null : (
        <span className="text-xs text-muted-foreground">Unlock this device to save</span>
      )}
      <AudiencePicker
        value={audience}
        people={people}
        disabled={isSaving}
        onChange={onAudienceChange}
      />
      <Button
        size="sm"
        disabled={isSaving || !isUnlocked || saved === undefined}
        aria-label={`Save dashboard ${draft.title}`}
        onClick={onSave}
      >
        {isSaving ? <Spinner data-icon="inline-start" /> : null}
        Save
      </Button>
    </Card>
  );
}

function EditCard({ edit }: { edit: DashboardEdit }) {
  return (
    <Card title={edit.title} detail={`Dashboard updated to revision ${edit.revision}`}>
      <OpenDashboard id={edit.dashboard} />
    </Card>
  );
}

function OpenDashboard({ id }: { id: string }) {
  return (
    <Button variant="outline" size="sm" asChild>
      <Link to="/dashboards/$id" params={{ id }}>
        Open
      </Link>
    </Button>
  );
}

function Card({
  title,
  detail,
  children,
}: {
  title: string;
  detail: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      data-slot="dashboard-card"
      className="flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border bg-card px-4 py-3"
    >
      <LayoutDashboardIcon className="size-4 shrink-0 text-muted-foreground" />
      <div className="flex min-w-40 flex-1 flex-col gap-1">
        <span className="truncate text-sm font-medium" title={title}>
          {title}
        </span>
        <div className="text-xs text-muted-foreground">{detail}</div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}
