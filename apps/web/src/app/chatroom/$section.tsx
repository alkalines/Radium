import { createFileRoute, notFound } from "@tanstack/react-router";

import { chatroomSections } from "@/components/chatroom/chatroom-settings";
import { AcpPanel } from "@/components/chatroom/acp-panel";
import { DashboardsPanel } from "@/components/chatroom/dashboards-panel";
import { LocalAiPanel } from "@/components/chatroom/local-ai-panel";
import { PermissionPolicyPanel } from "@/components/chatroom/permission-policy-panel";
import { PreferencesPanel } from "@/components/chatroom/preferences-panel";
import { ToolsPanel } from "@/components/chatroom/tools-panel";
import { SkillsPanel } from "@/components/chatroom/skills-panel";
import { WorkspaceSettingsGate } from "@/components/settings/workspace-settings-gate";
import { WorkerManagement } from "@/components/workspaces/worker-management";
import { requireSession } from "@/lib/require-session";

export const Route = createFileRoute("/chatroom/$section")({
  staticData: {
    pageTitle: "Chatroom",
    screen: "settings",
  },
  async beforeLoad({ params: { section }, context: { queryClient }, location }) {
    if (!chatroomSections.some((entry) => entry.value === section)) {
      throw notFound();
    }

    const session = await requireSession({ queryClient, location });
    return { session };
  },
  component: ChatroomPage,
});

const chatroomOwnerOnlyDetail =
  "Shared chat defaults, agents, tools, and MCP servers stay with the workspace owner. You can still start and use chats here.";

function ChatroomPage() {
  const { section } = Route.useParams();
  const chatroomSection = chatroomSections.find((entry) => entry.value === section);

  if (!chatroomSection) {
    throw notFound();
  }

  switch (chatroomSection.value) {
    case "skills":
      return (
        <WorkspaceSettingsGate title="Skills">
          <SkillsPanel />
        </WorkspaceSettingsGate>
      );
    // Both are personal: they show and change only what the reader decides.
    case "permissions":
      return (
        <WorkspaceSettingsGate title={chatroomSection.label}>
          <PermissionPolicyPanel />
        </WorkspaceSettingsGate>
      );
    case "dashboards":
      return (
        <WorkspaceSettingsGate title={chatroomSection.label}>
          <DashboardsPanel />
        </WorkspaceSettingsGate>
      );
    // Members may open the Workers page; it drops its owner controls itself.
    case "workers":
      return (
        <WorkspaceSettingsGate title={chatroomSection.label}>
          <WorkerManagement />
        </WorkspaceSettingsGate>
      );
    case "preferences":
      return (
        <WorkspaceSettingsGate
          title={chatroomSection.label}
          ownerOnlyDetail={chatroomOwnerOnlyDetail}
        >
          <PreferencesPanel />
        </WorkspaceSettingsGate>
      );
    case "local-ai":
      return (
        <WorkspaceSettingsGate
          title={chatroomSection.label}
          ownerOnlyDetail="Local engines, models, and tuning stay with the workspace owner. You can still start and use chats here."
        >
          <LocalAiPanel />
        </WorkspaceSettingsGate>
      );
    case "acp":
      return (
        <WorkspaceSettingsGate
          title={chatroomSection.label}
          ownerOnlyDetail={chatroomOwnerOnlyDetail}
        >
          <AcpPanel />
        </WorkspaceSettingsGate>
      );
    case "tools":
      return (
        <WorkspaceSettingsGate
          title={chatroomSection.label}
          ownerOnlyDetail={chatroomOwnerOnlyDetail}
        >
          <ToolsPanel />
        </WorkspaceSettingsGate>
      );
  }
}
