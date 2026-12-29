import type { ChatScope } from "contracts/chatroom/chat";
import { ChevronDownIcon, LockKeyholeIcon, UsersIcon } from "lucide-react";

import { AudienceMenuItems, audienceLabels } from "@/components/harness/audience-menu";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { WorkspacePerson } from "@/components/workspaces/use-workspace-people";

/** Who can open a dashboard. `members` counts only while the scope is `shared`. */
export type DashboardAudience = { scope: ChatScope; members: string[] };

/** A button that shows a dashboard's audience and opens the menu to change it. */
export function AudiencePicker({
  value,
  people,
  disabled = false,
  onChange,
}: {
  value: DashboardAudience;
  people: readonly WorkspacePerson[];
  disabled?: boolean;
  onChange: (audience: DashboardAudience) => void;
}) {
  let label: string = audienceLabels[value.scope];
  if (value.scope === "shared") {
    label = `${label} with ${value.members.length} ${value.members.length === 1 ? "person" : "people"}`;
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" disabled={disabled} aria-label={`Audience: ${label}`}>
          {value.scope === "personal" ? (
            <LockKeyholeIcon data-icon="inline-start" />
          ) : (
            <UsersIcon data-icon="inline-start" />
          )}
          {label}
          <ChevronDownIcon data-icon="inline-end" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel>Who can open it</DropdownMenuLabel>
        <AudienceMenuItems
          scope={value.scope}
          members={value.members}
          people={people}
          onScopeChange={(scope) => onChange({ ...value, scope })}
          onMembersChange={(members) => onChange({ ...value, members })}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
