import type { ChatScope } from "contracts/chatroom/chat";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import type { WorkspacePerson } from "@/components/workspaces/use-workspace-people";

export const audienceLabels = {
  personal: "Personal",
  shared: "Shared",
  workspace: "Workspace",
} satisfies Record<ChatScope, string>;

const descriptions = {
  personal: "Private to the person who creates it.",
  shared: "Only you and selected members.",
  workspace: "Visible to members of this workspace.",
} satisfies Record<ChatScope, string>;

/**
 * Menu items that pick who can open a chat or a dashboard: the scope, then the workspace members
 * of a shared one.
 */
export function AudienceMenuItems({
  scope,
  members,
  people,
  disabled = false,
  allowShared = true,
  onScopeChange,
  onMembersChange,
}: {
  scope: ChatScope;
  members: readonly string[];
  /** Who can be picked. */
  people: readonly WorkspacePerson[];
  disabled?: boolean;
  allowShared?: boolean;
  onScopeChange: (scope: ChatScope) => void;
  onMembersChange?: (members: string[]) => void;
}) {
  const scopes = (["personal", "shared", "workspace"] as const).filter(
    (entry) => allowShared || entry !== "shared",
  );
  return (
    <>
      <DropdownMenuRadioGroup value={scope}>
        {scopes.map((entry) => (
          <DropdownMenuRadioItem
            key={entry}
            value={entry}
            disabled={disabled}
            onSelect={(event) => {
              // The members to pick appear below, so the menu stays open.
              if (entry === "shared") event.preventDefault();
              if (entry !== scope) onScopeChange(entry);
            }}
          >
            <span className="flex flex-col gap-0.5">
              <span>{audienceLabels[entry]}</span>
              <span className="text-xs text-muted-foreground">{descriptions[entry]}</span>
            </span>
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      {scope === "shared" ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Members</DropdownMenuLabel>
          {people.map((person) => (
            <DropdownMenuCheckboxItem
              key={person.id}
              checked={members.includes(person.id)}
              disabled={disabled}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(checked) =>
                onMembersChange?.(
                  checked ? [...members, person.id] : members.filter((id) => id !== person.id),
                )
              }
            >
              {person.name}
            </DropdownMenuCheckboxItem>
          ))}
          {people.length === 0 ? <DropdownMenuLabel>No other members</DropdownMenuLabel> : null}
        </>
      ) : null}
    </>
  );
}
