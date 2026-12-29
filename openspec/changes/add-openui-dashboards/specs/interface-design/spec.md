# Interface design spec delta

## MODIFIED Requirements

### Requirement: Home's side column holds New session, search, and Projects with a toggleable filter

Home's 240px side column SHALL hold `New session` (level with the first group heading), `Playground` for owners, `Dashboards` for everyone, a small `Search <workspace>` field (32px), then the `Projects` heading with a new-folder button and the Project list (`All sessions`, `No project`, then each Project's tile and name); selecting a Project item SHALL filter the session list and reselecting SHALL clear it.

#### Scenario: Filtering Home by a Project

- **WHEN** the user selects a Project in the side column and selects it again
- **THEN** the list filters to that Project and then clears, the heading's dialog edits name, color, icon, and (for owners) the Project's Workers with folders and default Worker, and with no Projects the list says `No projects yet`

## ADDED Requirements

### Requirement: Home sections replace the session list

Selecting `Playground` or `Dashboards` in Home's side column SHALL replace the session list with that section's list and clear any Project or agent selection. Reselecting it SHALL return to the sessions.

#### Scenario: Selecting Dashboards

- **WHEN** a member selects `Dashboards` while a Project is selected
- **THEN** the Project filter clears, the content becomes the dashboard list, and the side-column search filters it
