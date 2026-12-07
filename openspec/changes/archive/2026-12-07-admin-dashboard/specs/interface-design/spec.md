# Spec Delta

## MODIFIED Requirements

### Requirement: The Tab strip has no Settings button; Settings open from the User menu

The 44px Tab strip SHALL hold Home, Session Tabs, and `+` on the left (Home one Tab gap from the first Tab) and the Workspace switcher directly before the User menu on the right; there SHALL be no Settings button, Settings open from the User menu, an Admin Dashboard entry SHALL appear in that menu only when the signed-in user is an instance admin and SHALL open the Admin screen, and a Help entry SHALL be added to that menu only once Radium has a help destination.

#### Scenario: Looking for Settings or a workspace switch in the strip

- **WHEN** the user scans the Tab strip
- **THEN** Settings is reachable only via the Better Auth UI `UserButton` (`size="icon"`: signed-in user, Admin Dashboard when the signed-in user is an instance admin, Settings, theme picker, account switching when enabled, Sign out; never switches workspaces) at the right end, with the flat workspace Chip (tile, name, stacked chevrons) directly before it

### Requirement: The URL decides which screen owns the Panel

The URL SHALL decide which screen owns the Panel through route `staticData.screen`; signed-out screens (`/auth/*`) and `/design` SHALL be `shell: "bare"` and skip the Window; and `Back to app` SHALL return from Settings or Admin to the previously focused Tab or Home.

#### Scenario: Navigating by URL

- **WHEN** the user opens `/` (Home), `/chat?draft=<tab>` (a `New session` draft Tab, `&project=<id>` seeding its Project), `/chat/$chatId` (a session Tab), a Settings route (`/settings/*`, `/gateway/*`, `/chatroom/*`, inside the Settings sidebar), or an Admin route (`/admin/*`, inside the Admin sidebar)
- **THEN** that screen owns the Panel, `/auth/*` and `/design` render bare without the Window, and `Back to app` from Settings or Admin returns to the previously focused Tab or Home

## ADDED Requirements

### Requirement: Admin mirrors the Settings layout with dedicated instance sections

The Admin screen SHALL reuse the Settings layout anatomy — a 240px sidebar with `Back to app`, a small search field, and one Admin section whose pages are Overview, Users, Workspaces, Permissions, Jobs, Storage, and Audit Logs — with lucide icons in `text-muted-foreground`, search hiding non-matching pages, and no workspace switcher or workspace subgroups. Admin pages are instance-scoped and render title, description, and Group lists like Settings pages.

#### Scenario: Admin moves between sections by URL

- **WHEN** an instance admin opens `/admin` and follows the sidebar to Users, Workspaces, Permissions, Jobs, Storage, or Audit Logs
- **THEN** each section is its own Admin route inside the same sidebar layout, the current page is marked active, and no workspace name or switcher appears

#### Scenario: Non-admin opens an Admin URL directly

- **WHEN** a signed-in non-admin opens an `/admin/*` route by URL
- **THEN** no admin pages are offered in the sidebar and no admin data loads; the page shows only the restricted-access notice
