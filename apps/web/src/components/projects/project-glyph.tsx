import type { ProjectSummary as ProjectRow } from "contracts/projects/project";

import { ProjectTile } from "@/components/harness/project-tile";
import type { Named } from "@/lib/crypto/use-decrypted-names";
import { WorkspaceIcon } from "@/components/workspaces/workspace-icon";

/** One Project as listed by `projects.list`, with its opened name and icon. */
export type ProjectSummary = Named<ProjectRow>;

/**
 * A Project's tile: its color with its icon. Projects reuse the workspace icon set, so unknown
 * or missing names fall back to the defaults the same way workspace tiles do.
 */
export function ProjectGlyph({
  project,
  className,
}: {
  project: { color?: string | null; icon?: string | null };
  className?: string;
}) {
  return (
    <ProjectTile color={project.color} className={className}>
      <WorkspaceIcon name={project.icon} />
    </ProjectTile>
  );
}
