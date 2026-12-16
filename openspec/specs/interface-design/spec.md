# Interface Design

## Purpose

The harness surface: the normative web UI spec for every screen of the web app (the `/design` route remains the demo-data reference, not a screen pattern). Motion tokens live in `apps/web/src/lib/motion.tsx` and visual tokens in `:root` / `.dark` in `apps/web/src/styles/app.css`; this spec states the observable rules those files implement. The keywords MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY follow RFC 2119; a preserved copy of the original prose spec is kept at `docs/deprecated/Interface_Design.md` for history only.

## Requirements

### Requirement: MUST rules block review and deviations are explained at the call site

A MUST rule in this spec SHALL block review, and any deviation from one MUST carry a `//` comment at the call site stating the reason.

#### Scenario: Reviewing a screen that breaks a MUST rule

- **WHEN** a changed screen violates a MUST rule without an explanation at the call site
- **THEN** the change is blocked in review

### Requirement: Product screens are a quiet tool surface, not a landing page

Every product screen SHALL be a quiet, dense, flat, neutral harness with neutral grays, one accent, no gradients, no shadows, and no decorative copy, with the empty Session as the only expressive surface; landing-page chrome SHALL NOT appear on product screens, and third-party branding SHALL NOT be copied (the values here are Radium's starting tokens, not a match target).

#### Scenario: Checking a new product screen

- **WHEN** a new screen is reviewed against the design intent
- **THEN** it has no hero section, eyebrow label (`01 / SECTION`), marketing tagline, stat strip, background grid behind content, glow outside the empty Session, or gradient text, and content and agent output carry the visual weight while chrome recedes

### Requirement: Harness vocabulary is used as defined, without synonyms

Component names, props, `data-*` attributes, docs, and reviews SHALL use the defined harness terms and SHALL NOT substitute synonyms.

#### Scenario: Naming a component or prop in review

- **WHEN** a new component, prop, `data-*` attribute, or doc passage names a harness concept
- **THEN** it uses the defined term in the table below rather than a synonym

| Term                            | Definition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Window**                      | The full viewport. Background `--chrome`. Holds the Tab strip and one Panel.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Tab strip**                   | 44px row at the top of the Window: Home, Session Tabs, and New-tab on the left; the Workspace switcher and the User menu on the right. Home sits one Tab gap from the first Tab. There is no Settings button; Settings open from the User menu.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Tab**                         | One open Session. Open Tabs persist on the device: reopening the app restores them. The active Tab is a Connected tab. A Tab's icon is its Project tile; a Session without a Project shows the new-session icon, and a working Tab shows its RunState instead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Connected tab**               | Whatever owns the Panel (Home or the active Tab) drawn as part of it: `bg-background`, 10px top radius, 36px tall, flush with the Panel, with concave 8px corners curving into the Panel's top edge (`TabEars`). While Settings are open, no Tab strip item is connected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **User menu**                   | Avatar at the right end of the Tab strip: the Better Auth UI `UserButton` (`components/auth/user/user-button.tsx`, `size="icon"`). Shows the signed-in user and opens Settings, the theme picker, account switching when enabled, and Sign out. It does not switch workspaces. A Help entry is added once Radium has a help destination.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Workspace switcher**          | Menu that changes the current workspace, rendered by the shared `WorkspaceSwitcher` (`components/workspaces/workspace-switcher.tsx`). In the Tab strip it is a flat Chip (workspace tile, name, stacked up/down chevrons) directly before the User menu. In the Settings sidebar it is the workspace section heading itself: the workspace name and stacked chevrons in heading style, with no tile, Tag, or Row surface. Both list every workspace with its role and link to workspace management. Workspace tiles use the workspace's icon and color (owner-set in General → Appearance).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Home**                        | The home screen, opened by the Home button in the Tab strip. It is not a Tab. v1 contents: side column (search, Projects) and the session list of the current workspace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Panel**                       | The inset content surface below the Tab strip: `bg-background`, no border, 10px radius, 8px gap to the Window side and bottom edges. Exactly one per Window. It has no border so the Connected tab reads as one surface with it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Session**                     | One conversation with agents. Belongs to a workspace and optionally to one Project.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Project**                     | A folder-like aggregate of Sessions in a workspace (`api.projects`): name, tile color, and icon, editable by its creator or the workspace owner; any workspace member may create one. The owner MAY list Workers for it, each with its own folder (absolute path), and mark one as the default; with one Worker, that one is the default. A new Session started in a Project runs on the default Worker when it is online, otherwise on no Worker. Sessions without a Project form the `No project` category. Personal Sessions inside a Project stay private to their creator. The owner sees per-Project usage (estimated cost of the last 30 days by harness, Gateway and ACP agents) from a usage icon button in the Home Project header, linking to Activity filtered to that Project; `No project` has the same button. Favicon-derived icons are planned.                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Group list**                  | A `bg-card` block of rows shaped like the Composer (`rounded-2xl`), with a Hairline border and Hairline dividers between Rows. The standard container for settings and entity lists. The Home session list is not a Group list (§5.1).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Row**                         | One entity in a Group list or session list: 40–56px tall, title + optional Tag + trailing controls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Tag**                         | Inline 11px label with 2px radius describing a Row (`API key`, `Account`, `Planned`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Composer**                    | The prompt input: text area plus a toolbar (`+` attach menu and the Tools button on the leading end; the Model control and send at the trailing end). In a New session the Session context line sits directly below it; inside a chat nothing does. While a tool call waits for approval, the Approval prompt temporarily takes its place in the same shape; the Composer stays mounted so its draft survives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Tools dialog**                | Dialog opened by the Composer's Tools button (a plain wrench, no count; `components/session/tools-dialog.tsx`). Built-in and Worker tools are one flat list of `ToolRow`s (`components/chatroom/tool-catalog.tsx`): tool icon (wrench fallback), raw tool id as Machine text, description below, Switch; `Approval`, `Unavailable` (no Worker yet), and `Soon` Tags. `Soon` tools are dimmed and cannot be switched on. Worker tools are `read`, `write` (the backend's `edit` and `create` as one choice), and `bash`. MCP servers are their own group. The footer links to `Tool Settings`, which uses the same rows. Worker tools MAY be enabled without a Worker; they run once one is picked. A draft's choices stay in its Tab and are sent with `CreateChat`; a saved chat writes its own override. Neither ever changes workspace defaults.                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Model control**               | One Composer trigger showing the model name and its reasoning level (`Claude Opus 5.5 Medium`), kept from the Chatroom prompt input. It opens a searchable picker: rows show the lab logo (a neutral model tile when the lab is unknown), `Lab: Model`, the logos of providers that can serve it, and a pin toggle, and the list ends with a `Manage models` option (Settings → Models); the footer picks the inference provider and the reasoning amount (plus a token budget when the model accepts one). Pinned models list first under `Pinned`; hidden models are left out unless selected (user preferences, `api.preferences`, shared across workspaces; workspace default pickers list every model). Changing the model keeps the provider and effort valid for it. For an ACP agent the same control lists the agent's own models alphabetically (lab inferred from the ID; a model the agent routes through several providers is one row, and the footer's provider selector picks the route, providers shown by name; pins are kept per agent; no hidden models or `Manage models`), the trigger adds the agent's Mode (`Sonnet 4.5 High Plan`), and the footer also holds Mode, Reasoning and the agent's other Options (see the acp capability spec). |
| **Session context**             | Where the Session runs. A New session shows it as one centered line under the Composer: `Project · Worker (Agent)` / branch; the Project shows its tile, and the first part opens the Run target picker (Project, Worker, Agent). Once the Session has a message the line goes away: the Session controls row (the Panel's top-right corner, under the User menu) holds context usage and `Worker (Agent)`, and the Project only shows in the Tab icon and on Home, because moving a Session between Projects is a Home action with a confirmation. Workers have no profiles; each connects once and runs as one OS user. Worker names are Inter, not Machine text; the branch is Machine text and truncates (full name in `title`). Until branches ship the branch chip stays hidden (`SessionBranch` renders nothing without a branch). People who can manage a New session but cannot configure Workers (members) get a Project chip and a plain Worker label.                                                                                                                                                                                                                                                                                                  |
| **Run target picker**           | Popover (320px) that stays short however many Workers a workspace has: a summary of rows with their current values drills into one searchable list per part, capped at 256px and scrolling. Under a New session's Composer it opens upward with Project, Worker, and Agent rows; the Project list ends with `+ Add project` (opens the Project dialog). In a chat's Session controls row it opens downward with Worker and Agent only, and the Agent row is inert. Workers list only the workspace's active identities, never revoked ones, with their online state (Workers report presence while connected; online for 60s after the last report). There is no Directory choice: the backend derives it as the Project's folder for that Worker, else the Worker's temp folder (`<os temp>/radium`). A newly picked Worker starts with the workspace's default Worker tools. Picking returns to the summary; Backspace in an empty search steps back; closing resets to the summary. View switches are instant.                                                                                                                                                                                                                                                  |
| **Agent**                       | The harness that runs the Session: the built-in Radium agent (default; not shown in the Session controls) or an external harness over ACP (Agent Client Protocol) installed on the chosen Worker, shown by name only in parentheses (`Worker (Claude Code)`); logos appear only inside the Run target picker. An agent that offers a Gateway profile also gets a `<Name> · Gateway` entry whose model calls go through the Radium Gateway (see the acp capability spec, Gateway mode); it is listed only where the Worker's Gateway access is on, and the Session shows an alert while the key is missing, pending or off. The Agent is chosen before the first message and never changes for that Session; only the model within the harness does. Changing a draft's Worker falls back to the built-in agent when the chosen ACP agent is not installed there. ACP Sessions render through `AcpSessionScreen` (`components/session/acp/`; the owner-visible agent catalog is `components/session/agents.ts`), see [ACP](ACP.md).                                                                                                                                                                                                                                 |
| **Chip**                        | A compact ghost selector or label (`Button variant="ghost" size="xs"`, muted text), such as the Session context items and the Tab strip Workspace switcher.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Run**, **Step**, **RunState** | Agent execution, its units, and their lifecycle (§6).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Machine text**                | Code, commands, file paths, branch names, model IDs, and keyboard shortcuts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Hairline**                    | 1px border using `border-border`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Motion token**                | A named duration, easing, spring, or stagger from `lib/motion.tsx`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### Requirement: Harness tokens are defined once and override the shadcn variables

Harness tokens SHALL be defined in `:root` and `.dark` in `app.css`, overriding the shadcn variables (`--background`, `--card`, `--muted`, `--border`, `--primary`, `--radius`, …) so shadcn components, Better Auth UI, and portaled menus restyle without per-component overrides, with the dark surface values in the table below.

#### Scenario: A portaled menu or Better Auth UI view renders

- **WHEN** a shadcn component, Better Auth UI view, or portaled menu appears on a harness screen
- **THEN** it uses the harness `--background`/`--card`/`--border`/`--radius` values with no per-component color overrides

| Token                 | Value                   | Use                                                                         |
| --------------------- | ----------------------- | --------------------------------------------------------------------------- |
| `--chrome`            | `#080808`               | Window background, Tab strip.                                               |
| `--background`        | `#161616`               | Panel.                                                                      |
| `--card`              | `#222222`               | Group list, Composer.                                                       |
| `--accent`            | `#2c2c2c`               | Hover and selected Row, active nav item, active Tab.                        |
| `--muted`             | `#1c1c1c`               | Code blocks, terminal output.                                               |
| `--tag`               | `#2e2e2e`               | Tag background.                                                             |
| `--border`            | `rgb(255 255 255 / 8%)` | Hairlines.                                                                  |
| `--foreground`        | `#ededed`               | Titles and body.                                                            |
| `--muted-foreground`  | `#a0a0a0`               | Secondary text, descriptions.                                               |
| `--subtle-foreground` | `#707070`               | Group headings (`Today`), placeholders, inactive Tab titles.                |
| `--primary`           | `#ededed`               | Primary button (near-white on dark). Not a brand color.                     |
| `--brand`             | Radium orange           | Default tile color and the empty Session glow. Never buttons or status.     |
| `--tile-<color>`      | `brand`, `red`, …       | Workspace and Project tiles only (tokens in `app.css`); white glyph on top. |

### Requirement: Components MUST use semantic utilities, never raw palette values

Components MUST use semantic utilities (`bg-card`, `text-muted-foreground`, `border-border`) and SHALL NOT use hex, oklch, or palette classes (`bg-zinc-900`) in components.

#### Scenario: Reviewing a component's classes

- **WHEN** a component is checked for color values
- **THEN** every color comes from a semantic token utility and none is a hex, oklch literal, or palette class

### Requirement: Surfaces stack at most three deep and harness screens add no shadows

Surfaces SHALL stack at most three deep (`--chrome` → `--background` → `--card`), with elevation expressed by these steps only, and `shadow-*` utilities MUST NOT be added on Harness screens (shadcn's own popover shadows are acceptable).

#### Scenario: A new surface is layered on a screen

- **WHEN** a designer adds a raised surface to a harness screen
- **THEN** it takes one of the three token steps and carries no added `shadow-*` utility, while an unmodified shadcn popover keeps its own shadow

### Requirement: Typography follows the token table, live numbers MUST use tabular figures, and only Machine text is mono

Typography SHALL follow the table below, with exactly one `text-base` screen title per screen and nothing above `text-base` on product screens; labels, statuses, and numbers in prose SHALL stay in Inter; and live-updating numbers MUST use `tabular-nums`.

#### Scenario: A live-updating count changes beside a model ID

- **WHEN** a usage count updates in place next to a model ID
- **THEN** the count uses `tabular-nums` in Inter without shifting layout, the model ID (Machine text at `font-mono text-[13px]`) is the only mono text, a title truncated in a Row exposes its full value via `Tooltip` or `title`, and a Nerd Font icon in an agent-generated title renders through the bundled Symbols Nerd Font `unicode-range` fallback that downloads only when such a character is shown

| Role                             | Spec                                                                                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base                             | Inter Variable, `text-sm` (14px). Dense lists MAY use `text-[13px]`.                                                                                |
| Screen title                     | `text-base font-medium`. One per screen. No serif, nothing above `text-base` on product screens; the empty Session's wordmark is artwork, not type. |
| Section heading                  | `text-sm font-medium`.                                                                                                                              |
| Group heading (`Today`, `Older`) | `text-sm text-subtle-foreground`.                                                                                                                   |
| Description                      | `text-sm text-muted-foreground`.                                                                                                                    |
| Tag                              | `text-[11px] font-medium`, 2px radius, `bg-tag`, Hairline.                                                                                          |
| Machine text                     | `font-mono text-[13px]` (JetBrains Mono), only for the Machine text values. Labels, statuses, and numbers in prose stay in Inter.                   |
| Empty Session wordmark           | `RadiumWordmark` (`components/agentic/radium-wordmark.tsx`), 56–64px tall, inside the screen's `h1`. It replaces a text greeting.                   |

### Requirement: Geometry follows the radius/height table, content caps at 760px, and side columns are 240px centered

Geometry SHALL follow the table below; settings and conversation content SHALL each cap at 760px; Home and Settings SHALL use a 240px side column plus content, centered in the Panel (max 1040px) with 48px top padding, holding navigation and a small 32px search field, never a large one.

#### Scenario: Measuring a Settings page and the Composer

- **WHEN** a Settings section and the Composer are rendered
- **THEN** both sit in the 760px column with `rounded-2xl` corners, and the side column is 240px with a 32px search field

| Element                        | Radius                          | Height             |
| ------------------------------ | ------------------------------- | ------------------ |
| Panel                          | 10px (`rounded-[10px]`)         | —                  |
| Group list                     | `rounded-2xl`, same as Composer | Rows 40–56px       |
| Connected tab                  | 10px top (`rounded-t-[10px]`)   | 36px               |
| Menu item                      | 6px (`rounded-md`)              | 28–32px            |
| Side-column item, small search | `rounded-xl`                    | 32px               |
| Chip                           | from `--radius`                 | 24px (`size="xs"`) |
| Buttons, inputs                | from `--radius` (6px base)      | 28–32px            |
| Tag                            | 2px (`rounded-[2px]`)           | 16px               |
| Composer                       | 16px (`rounded-2xl`)            | ≥ 96px             |

### Requirement: The Window MUST NOT have a persistent sidebar

The Window MUST NOT have a persistent sidebar; navigation SHALL live in the Tab strip, Home, and Settings, and screen-level side columns (Home, Settings) SHALL be part of the screen, not the Window.

#### Scenario: Opening the app

- **WHEN** the Window first renders
- **THEN** there is no sidebar rail, and only the Tab strip and the one Panel are present

### Requirement: Exactly one Panel exists and at most one Tab strip item is connected

There SHALL be exactly one Panel per Window (`bg-background`, no border, 10px radius, 8px gap to the Window side and bottom edges; no border so the Connected tab reads as one surface with it), and at most one Tab strip item SHALL be connected — Home or the active Tab, none while Settings are open — with inactive Tabs as plain text on `--chrome` and Home flush with the Panel's left edge as a Connected tab with no left ear.

#### Scenario: Switching between Home, a Session Tab, and Settings

- **WHEN** the user moves from Home to a Session Tab and then opens Settings
- **THEN** exactly the owner of the Panel is drawn connected (Home, then that Tab, then none in Settings), the Panel squares its top-left corner behind a connected Home, and the Panel never gains a border

### Requirement: The Tab strip has no Settings button; Settings open from the User menu

The 44px Tab strip SHALL hold Home, Session Tabs, and `+` on the left (Home one Tab gap from the first Tab) and the Workspace switcher directly before the User menu on the right; there SHALL be no Settings button, Settings open from the User menu, an Admin Dashboard entry SHALL appear in that menu only when the signed-in user is an instance admin and SHALL open the Admin screen, and a Help entry SHALL be added to that menu only once Radium has a help destination.

#### Scenario: Looking for Settings or a workspace switch in the strip

- **WHEN** the user scans the Tab strip
- **THEN** Settings is reachable only via the Better Auth UI `UserButton` (`size="icon"`: signed-in user, Admin Dashboard when the signed-in user is an instance admin, Settings, theme picker, account switching when enabled, Sign out; never switches workspaces) at the right end, with the flat workspace Chip (tile, name, stacked chevrons) directly before it

### Requirement: The current workspace is Window state persisted on the device

The current workspace SHALL be Window state: the Workspace switcher (Tab strip flat Chip, or the Settings heading itself — name and stacked chevrons in heading style, no tile, Tag, or Row surface) changes it in both places, both listing every workspace with its role and linking to workspace management, Home, the Session context, and Settings all show it, and it persists on the device (`WorkspaceProvider`).

#### Scenario: Switching workspace and reloading

- **WHEN** the user switches workspace in the Tab strip and reloads the app
- **THEN** Home, the Session context, and Settings still show the switched workspace

### Requirement: The URL decides which screen owns the Panel

The URL SHALL decide which screen owns the Panel through route `staticData.screen`; signed-out screens (`/auth/*`) and `/design` SHALL be `shell: "bare"` and skip the Window; and `Back to app` SHALL return from Settings or Admin to the previously focused Tab or Home.

#### Scenario: Navigating by URL

- **WHEN** the user opens `/` (Home), `/chat?draft=<tab>` (a `New session` draft Tab, `&project=<id>` seeding its Project), `/chat/$chatId` (a session Tab), a Settings route (`/settings/*`, `/gateway/*`, `/chatroom/*`, inside the Settings sidebar), or an Admin route (`/admin/*`, inside the Admin sidebar)
- **THEN** that screen owns the Panel, `/auth/*` and `/design` render bare without the Window, and `Back to app` from Settings or Admin returns to the previously focused Tab or Home

### Requirement: The Window keeps every open Tab's Session mounted

The Window (`components/window/harness-window.tsx`) SHALL keep every open Tab's Session mounted, hidden when inactive, so a stream keeps running while another Tab or screen is shown, and the chat routes SHALL render nothing themselves.

#### Scenario: A stream finishes in a hidden Tab

- **WHEN** a generation streams in a Tab the user has switched away from
- **THEN** it keeps running, and returning to the Tab shows the completed reply without a refetch gap

### Requirement: Opening, sending, closing, and reordering Tabs follow Tab-strip rules

Opening a Session SHALL focus its open Tab if one exists and otherwise append and focus a new one; sending a draft's first message SHALL keep its Tab and move the URL to the new chat; closing the active Tab SHALL focus its right neighbor, else the left, else Home; reordering by drag SHALL persist the new order while Home and `+` do not move; and `+` SHALL create an empty `New session` Tab.

#### Scenario: Closing and reordering Tabs

- **WHEN** the user closes the active Tab in the middle of the strip and drags another Tab
- **THEN** focus moves to the right neighbor, the dragged order persists across reload, and Home and `+` never moved

### Requirement: Open Tabs MUST persist locally, MUST NOT be stored on the server, and hold only IDs and display hints

Open Tabs MUST persist in `localStorage` (versioned key, every read and write wrapped in `try/catch`), MUST NOT be stored on the server, and SHALL store only IDs and display hints; session content SHALL always load from the backend, and a Tab whose session no longer exists or is no longer accessible SHALL be dropped.

#### Scenario: Reopening the app with a Session deleted elsewhere

- **WHEN** the app reopens with persisted Tabs (`components/window/window-tabs.ts`) and one Tab's session was deleted in another client
- **THEN** the valid Tabs are restored, content loads from the backend, and the dead Tab is dropped

### Requirement: Per-Tab state MUST survive reload without leaking across Tabs or into defaults

Each Tab's own state MUST survive a reload without leaking into another Tab or any default, keyed by Tab id (`components/session/tab-state.ts`, `radium.tab-state.v1`); saved chats SHALL read visibility, Worker, Project, and tools from the server, never from the snapshot; and a snapshot SHALL be deleted when its Tab closes or becomes unavailable.

#### Scenario: Reloading with two draft Tabs in different workspaces

- **WHEN** the app reloads with drafts holding different choices
- **THEN** each surviving Tab restores only its own Composer text (not attachments), model, provider, reasoning, and agent — and for drafts, workspace, visibility (every draft starts `Personal`), Worker, Project, and tool choices — while a draft snapshot for another workspace discards its choices and nothing becomes a workspace or user default

### Requirement: Notifications render as toaster cards at the Window's top right

Notifications (see the notifications capability spec) SHALL render as cards in their own Toaster (`NotificationToaster`, `components/notifications/notification-toast.tsx`) at the Window's top right, newest on top and expanded; a notification about the Session the user is looking at SHALL show no toast, and app feedback toasts SHALL keep the default Toaster.

#### Scenario: A notification arrives for the visible and for a hidden Session

- **WHEN** a notification fires for the Session in the active Tab and another fires for a different Session
- **THEN** the first shows no toast and the second appears as a 20px-radius `bg-popover` card with a 36px status-colored category tile, title, and up to two body lines, keeping a popover shadow as a floating overlay; clicking it opens its target, the round X on its top-left corner (hover/focus, always on touch) or a swipe dismisses it, and it stays 8s then fades in place

### Requirement: Every screen reuses the Session's surfaces

Every screen SHALL reuse the Session's surfaces: settings lists sit in Composer-shaped Group lists (`rounded-2xl`, `bg-card`, Hairline border), and interactive items use the same rounded, neutral treatment (`rounded-xl` items, `bg-accent` for selection).

#### Scenario: Opening a Settings list beside a Session

- **WHEN** a settings list and a Session are compared
- **THEN** the list uses the Composer's `rounded-2xl`/`bg-card`/Hairline shape and `rounded-xl` items with `bg-accent` selection, like the Session's own surfaces

### Requirement: Home's side column holds New session, search, and Projects with a toggleable filter

Home's 240px side column SHALL hold `New session` (level with the first group heading), a small `Search <workspace>` field (32px), then the `Projects` heading with a new-folder button and the Project list (`All sessions`, `No project`, then each Project's tile and name); selecting an item SHALL filter the session list and reselecting SHALL clear it.

#### Scenario: Filtering Home by a Project

- **WHEN** the user selects a Project in the side column and selects it again
- **THEN** the list filters to that Project and then clears, the heading's dialog edits name, color, icon, and (for owners) the Project's Workers with folders and default Worker, and with no Projects the list says `No projects yet`

### Requirement: Owners get an Agents section on Home mutually exclusive with the Project filter

For owners only, Home SHALL list enabled ACP agents that can list sessions on some Worker below Projects (icon and name); selecting one (mutually exclusive with the Project filter) SHALL replace the content with that agent's synced session index, and opening a Row SHALL open its Session, creating it from the agent session when Radium has none yet.

#### Scenario: Opening an agent session from the Agents index

- **WHEN** the owner selects an agent under `Agents`
- **THEN** the content becomes a header with the agent, sync status, and Refresh over Rows grouped by recency (Project tile or folder icon, title, directory or Project name, Worker name when the agent runs on several, muted `Offline` marker, relative time; search uses the side-column field), and opening a Row creates and opens its Session if Radium had none

### Requirement: Home content groups pinned and recent sessions as borderless Rows on the Panel

Home content SHALL show the current workspace's sessions grouped as `Pinned`, then by recency (`Today`, `Yesterday`, `Older`), each a Group heading followed by Rows directly on the Panel with no card, border, or dividers, where a Row is a `rounded-xl` item getting `bg-accent` only on hover or while its menu is open.

#### Scenario: Scanning the Home session list

- **WHEN** Home renders pinned and recent sessions
- **THEN** headings group plain `rounded-xl` Rows directly on the Panel with no card or dividers, accent appearing only on hover or an open menu

### Requirement: A selected Project shows a header row with New session and a creator/owner menu

With a Project selected, Home SHALL show a header row with its tile and name (the screen title), `New session` (a draft in that Project), and, for its creator or the workspace owner, a `…` menu (Edit, Delete) where deleting detaches its Sessions and never deletes them.

#### Scenario: Deleting a Project from its Home header

- **WHEN** a Project's creator or the workspace owner chooses Delete in the Home header menu
- **THEN** the Project is deleted and its Sessions are detached, never deleted

### Requirement: Home paging shows 50 Rows at a time and lists unopened agent sessions by recency

`Pinned` SHALL hold every pinned Session; the rest of the list SHALL show 50 Rows, newest first, with `Load more` adding 50 behind a spinner; showing any list SHALL refresh the agents' indexes, and search SHALL filter the loaded Rows.

#### Scenario: Loading more Home sessions

- **WHEN** the user pages through `All sessions`
- **THEN** 50 newest Rows show first and each `Load more` adds 50 more with a spinner while loading

### Requirement: Unopened agent sessions interleave on every owner list and open into bound Sessions

For the owner, every list (`All sessions`, `No project`, a Project) SHALL hold not-yet-opened agent sessions (`acp.ListUnopenedAgentSessions`) interleaved by recency, so sessions started in Zed or the agent's CLI appear without opening `Agents`; opening one SHALL create the Session bound to that agent session and then open it as an ordinary Row, and disabled agents SHALL contribute no Rows.

#### Scenario: An externally started agent session appears on Home

- **WHEN** the owner opens `All sessions` and an agent session was started outside Radium
- **THEN** it appears interleaved by recency — Project tile when its directory is a Project folder, else the agent's icon, then title, relative time, agent name, and a muted `Offline` marker, with no `…` menu — and opening it creates and opens the bound Session

### Requirement: Home Session Rows show tile, title, and time with a hover menu that never opens the Session

Session Rows SHALL show the Project tile (chat emoji without a Project; RunState while streaming), title, and always-visible relative time (`tabular-nums`); for manageable sessions and visible ACP sessions a `…` menu SHALL appear after the time on hover or keyboard focus, stay while open, and never open the session; Regenerate title and Move to project SHALL appear only for sessions the user can manage.

#### Scenario: Opening a Row's menu without opening the Session

- **WHEN** the user hovers Row time and opens its `…` menu (Pin, Rename, Regenerate title, Move to project, Delete)
- **THEN** the menu stays visible while open and the Session does not open, and Regenerate/Move are absent for sessions the user cannot manage

### Requirement: Moving a saved Session to a Project MUST be confirmed and is a Home-only action

Move to project MUST be confirmed in an alert dialog naming the session and target; it SHALL be the only place a saved Session changes Project; and Settings and Help SHALL NOT be on Home (they live in the User menu).

#### Scenario: Moving a Session to a Project from Home

- **WHEN** the user picks Move to project from a Row's `…` menu
- **THEN** an alert dialog naming the session and the target Project must be confirmed before anything changes, and no other surface offers moving a saved Session

### Requirement: Settings has a 240px sidebar with Account following the user and workspace subgroups

Settings SHALL have a 240px sidebar with `Back to app`, a small search field, then the Account section following the user and the workspace section headed by the Workspace switcher as a full-width side-column-shaped row, its pages in labelled subgroups; search SHALL hide subgroups without matches and icons SHALL be lucide in `text-muted-foreground`.

#### Scenario: Searching Settings for a page

- **WHEN** the user types in the Settings search field
- **THEN** only subgroups with matches remain visible — Account (Account, Security, Better Auth UI plugin pages, then Models holding the user's pinned and hidden models and Notifications holding categories, sounds, this device's permission and Web Push, and push devices) and the workspace groups Workspace (General, Workers), Gateway (Models, Providers, Routing, Limits, API keys), Chat (Chat defaults, Tools), Observability (Activity, Logs, Telemetry) under the `<tile> Workspace: <name> ⌄` switcher heading with the tile aligned with the page icons — and wide data pages (Activity, Logs, Telemetry) MAY exceed the 760px column

### Requirement: Admin mirrors the Settings layout with dedicated instance sections

The Admin screen SHALL reuse the Settings layout anatomy — a 240px sidebar with `Back to app`, a small search field, and one Admin section whose pages are Overview, Users, Workspaces, Permissions, Jobs, Storage, and Audit Logs — with lucide icons in `text-muted-foreground`, search hiding non-matching pages, and no workspace switcher or workspace subgroups. Admin pages are instance-scoped and render title, description, and Group lists like Settings pages.

#### Scenario: Admin moves between sections by URL

- **WHEN** an instance admin opens `/admin` and follows the sidebar to Users, Workspaces, Permissions, Jobs, Storage, or Audit Logs
- **THEN** each section is its own Admin route inside the same sidebar layout, the current page is marked active, and no workspace name or switcher appears

#### Scenario: Non-admin opens an Admin URL directly

- **WHEN** a signed-in non-admin opens an `/admin/*` route by URL
- **THEN** no admin pages are offered in the sidebar and no admin data loads; the page shows only the restricted-access notice

### Requirement: Settings General groups and workspace Tools defaults follow the Tools-dialog rows

General SHALL group Workspace (name), Appearance (one icon-and-color popover that saves on pick), Members, Archived, then the Archive action on its own; switching workspaces SHALL NOT be a Settings page (it lives in the Workspace switcher); and Tools SHALL hold workspace defaults as one flat Tools list (built-in and default Worker tools, applied when a Worker is picked) then MCP servers, in Tools-dialog row style.

#### Scenario: Changing workspace defaults for tools

- **WHEN** an owner edits the Tools settings page
- **THEN** built-in and default Worker tools appear as one flat list in Tools-dialog row style followed by MCP servers, with no workspace-switching page

### Requirement: Workspace pages MUST name their workspace in the screen title

Workspace settings pages MUST name their workspace in the screen title (`<tile> workspace / Page`, `WorkspacePageHeader`).

#### Scenario: Identifying which workspace a settings page edits

- **WHEN** any workspace settings page renders
- **THEN** its title contains the workspace tile and name in `<tile> workspace / Page` form

### Requirement: Member workspace pages stay readable and read-only with an owners-only notice

For a workspace where the user is a Member, workspace pages SHALL stay readable where the backend allows it, drop editing controls, and say that only owners can change them (see the workspaces capability spec).

#### Scenario: A Member opens a workspace settings page

- **WHEN** a Member opens General settings for a workspace they do not own
- **THEN** the page is readable without editing controls and says only owners can change them

### Requirement: Settings content is title, description, and sections of Group lists with fixed Row anatomy

Settings content SHALL be a screen title plus description, then sections of one Section heading (indenting to the Row content, `px-4`) followed by one Group list, whose Rows follow: leading 16px icon · title · optional Tag · optional second-line description · trailing control (`Select`, `Switch`, `Button variant="outline" size="sm"`, or `…` menu).

#### Scenario: Reading a Settings section

- **WHEN** a Settings page renders its sections
- **THEN** each heading indents to the Row content above one Group list whose Rows follow icon · title · Tag · description · trailing control

### Requirement: Credentials MUST stay masked in Settings Rows

Credential Rows MUST stay masked and SHALL never show secret values.

#### Scenario: Opening the Credentials list

- **WHEN** an owner manages credentials from a provider Row
- **THEN** only that connection’s credentials appear, with masked previews and no stored secret values

### Requirement: The empty Session centers wordmark, Composer, and context line; the glow MUST unmount on the first message

An empty Session SHALL show the Radium wordmark, Composer, and Session context line (`Project · Worker (Agent)`) vertically centered, max 640px wide, with no text greeting; `SessionAmbient` MAY render behind it; the glow and wordmark SHALL be the only decorative elements in the product, and they MUST unmount once the Session has a message.

#### Scenario: Sending the first message in a new Session

- **WHEN** the first message is sent from the empty Session
- **THEN** the wordmark and ambient glow unmount, and while empty the ambient MAY show a soft brand-tinted glow plus a masked, slowly drifting dot field behind the centered stack

### Requirement: The wordmark boots with a cascade and cursor proximity, statically under reduced motion

On mount the wordmark SHALL drop its letters in with a cascade and a brand-colored charge cooling to the foreground, then lift and crossfade each letter to `--brand` as the cursor approaches (solid per-letter fills, never gradient text); this boot SHALL be the one exception to `initial={false}` for content present at load; under reduced motion it SHALL be static with no pointer listener.

#### Scenario: Loading an empty Session with reduced motion preferred

- **WHEN** the empty Session mounts for a user with reduced motion preferred
- **THEN** the wordmark renders statically with no cascade, charge, or pointer listener

### Requirement: The active Session docks the Composer and keeps draft choices while loading

An active Session SHALL show messages in a 760px column under the Session controls row with the Composer docked to the bottom and nothing below it; empty-to-active SHALL move the Composer via shared `layoutId` (Reflow), not a fade, keeping it mounted so the model choice survives; while the created chat loads, the draft's Project, Worker, Tools, and model SHALL stay visible instead of a loading state.

#### Scenario: The first send transitions empty to active

- **WHEN** the first message is sent in a draft Tab
- **THEN** the Composer reflows via its shared `layoutId` staying mounted, and the draft's choices remain visible while the chat loads

### Requirement: User turns are secondary Bubbles with a hover-revealed footer

User turns SHALL use `Bubble variant="secondary" align="end"`, with their footer (fork, revert, copy) revealing on hover or focus.

#### Scenario: Revealing a user turn's footer

- **WHEN** the pointer hovers a user turn or keyboard focus enters its footer
- **THEN** the fork, revert, and copy actions reveal

### Requirement: Assistant turns are unboxed text with Trace steps and a hover-revealed footer

Assistant turns SHALL be unboxed text with `Trace` Steps above the answer and a footer holding the actions (regenerate, copy, fork), then agent/model/performance details; Regenerate SHALL restart the reply from its user turn; and the actions SHALL reveal on pointer-over, footer focus, or an open fork list, stay visible on touch, and while hidden leave the flow so the details slide left into their place.

#### Scenario: Hovering and leaving an assistant turn

- **WHEN** the pointer leaves an assistant turn that is not focused and has no open fork list
- **THEN** its actions leave the flow and the details — agent name, model as `Lab: Model` (model ID when the workspace no longer lists it, the ID as tooltip), and generation performance — slide left into their place, while on a touch screen the actions remain visible

### Requirement: A pending tool approval replaces the Composer one call at a time, except Code Mode counts down per prompt

A pending tool approval SHALL replace the Composer with a Composer-shaped `ApprovalPrompt` card (`awaiting` border) showing what will run, then `Reject with reason`, `Reject` (Esc), and `Approve` (⌘/Ctrl+Enter); several pending calls SHALL be answered one at a time (`1 of N`), except Code Mode prompts, which each show at once stacked with their own countdown and shortcuts on the first.

#### Scenario: Two ordinary approvals and stacked Code Mode prompts

- **WHEN** two tool calls await approval, then Code Mode prompts open
- **THEN** the ordinary calls are answered one at a time as `1 of N` — `Reject with reason` swapping the toolbar for a reason field (Enter sends, Esc goes back), a denial leaving an outcome Marker in the turn and `TerminalLog`/`CodeBlock` output rendering inline — while every Code Mode prompt (approval or question) shows at once stacked with its own countdown and shortcuts on the first

### Requirement: A pending question replaces the Composer with a Questionnaire flow

A pending `question` call (after any approvals of the same step) SHALL replace the Composer the same way (`QuestionPrompt`, `awaiting` border) with the shadcn `Questionnaire`: one question at a time (`header` above the question, `N of M`), number-key choices (checkboxes when `multiple`), a `Type your own answer…` field, then `Dismiss` (Esc), `Back`, `Skip`, and `Next`/`Submit`; answers SHALL continue the turn and Dismiss SHALL leave the call `Dismissed` awaiting the next message.

#### Scenario: Answering and dismissing a question prompt

- **WHEN** the user picks a choice with its number key and later dismisses another question with Esc
- **THEN** the answer continues the turn, and the dismissed call stays `Dismissed` until the next message

### Requirement: The latest todo list sits in the prompt slot as an animated tray with fixed state markers

The latest `todo_write` list SHALL be the top of the prompt slot (`TodoPanel`): Composer-width (or prompt-width), rounded top corners, no bottom border, while the slot squares its top corners until the tray has left so the slot's top border divides one extended input, with a foldable `Todos done/total` header shown while items are open; markers SHALL be one 16px SVG square each per the table below, and only the tray SHALL animate.

#### Scenario: The model completes the last todo

- **WHEN** the final todo item is checked during a run
- **THEN** the tray rises in with a `clip-path` reveal, holds while the last check draws in and its strikethrough fades in, then sinks back — the in-progress dot growing in and pulsing via CSS (`motion-reduce` off) and the done count swapping meanwhile, added rows revealing and existing rows shifting with `layout` — while the same list renders statically in the call's Trace step

| Todo state  | Marker                                      | Text                  |
| ----------- | ------------------------------------------- | --------------------- |
| Completed   | Filled green square with a check            | Muted, struck-through |
| In progress | Outlined foreground square with a small dot | Foreground            |
| Pending     | Outlined muted square                       | Muted                 |

### Requirement: Tool steps stream their bodies live and show no status dot while writing

A tool call's Trace line SHALL read verb + subject (Machine text for commands and paths) with trailing detail (`+added −removed` for writes, the read range, todo progress); its body SHALL be open while the model writes the call, rendering the input live as it streams; and while a write, edit, or todo update streams or runs, its line SHALL show no status dot.

#### Scenario: Watching a file write stream in

- **WHEN** the model writes a file through a tool call
- **THEN** the shimmering verb carries the state with no status dot while the command shows in the terminal, created content renders numbered following the newest line, and edits render as per-file diffs; once applied, edits show the Worker receipt's diff with file line numbers and reads show numbered content plus where a truncated read continues

### Requirement: Reverting restores the turn's text into the Composer above a Restore card

Reverting to a user turn SHALL remove it and everything after it, put its text and files back in the Composer, and show a `Reverted N messages` / `Restore` card above the Composer; reverting the first turn SHALL leave a sendable empty conversation and the original prompt SHALL never return as a pending turn; Restore SHALL bring back the messages and previous draft, and the next send or retry SHALL make the revert durable.

#### Scenario: Reverting and then restoring

- **WHEN** the user reverts to a user turn and then clicks Restore before sending
- **THEN** the removed messages and previous draft return, and only a subsequent send or retry makes the revert durable

### Requirement: An interrupted turn shows a detached card, survives reload, and F5 retries instead of reloading

A turn stopped before its reply finished SHALL show a detached `RunInterruptionCard` above the prompt slot (neutral border) with `Retry` (F5), `Copy error`, and `Switch model`, yielding to any pending approval, question, or revert; Retry SHALL continue after the last completed step with the now-selected model and never add a user message; the backend SHALL record the interruption on the chat until the next request; and plain F5 SHALL retry instead of reloading.

#### Scenario: Reloading mid-reply and pressing F5

- **WHEN** the page reloads mid-reply (Stop, page closed or reloaded mid-reply, or a request error such as a reached usage limit) and the interruption card is showing in the visible Tab
- **THEN** the card shows `Request failed` with the error or `Interrupted` (icon and title in `failed` color, `Interrupted` muted; `Copy error` on failures only; `Switch model` opens the Composer's Model control), a plain F5 retries from the last completed step with the currently selected model and adds no user message while Ctrl/⌘/Shift+F5 still reloads, and the card survives the reload until the next request

### Requirement: The run target freezes for ACP Sessions and stays editable for the built-in agent

Once the Session has a message, the run target SHALL be fixed for an ACP agent (the process lives on a Worker), so the Worker SHALL lock once an ACP agent is chosen; for the built-in agent (server-side, calling Worker tools only) the Worker and Tools SHALL stay editable by whoever can manage the chat, with the directory following them; and the Project and the Agent SHALL never change from the Session.

#### Scenario: Changing the Worker mid-chat for each agent kind

- **WHEN** a user with chat-management rights changes the Worker in a built-in chat and tries the same in an ACP chat
- **THEN** the built-in chat accepts the new Worker and tools, the ACP chat's Worker is locked, and neither chat's Project or Agent changes from the Session

### Requirement: All agentic components take a typed RunState rendered as `data-state`

All agentic components SHALL take `state: RunState` (`apps/web/src/components/agentic/agent-status.tsx`) and render it as `data-state`, with the states mapped to signal tokens and indicators in the table below.

#### Scenario: A Step enters the awaiting state

- **WHEN** a component receives `state="awaiting"`
- **THEN** it renders `data-state="awaiting"` with the `signal-awaiting` pulse, and only an Approval or Question prompt may additionally use a colored border

| RunState                      | Signal token      | Indicator                                                                                     |
| ----------------------------- | ----------------- | --------------------------------------------------------------------------------------------- |
| `idle`, `queued`, `cancelled` | `signal-idle`     | Still dot.                                                                                    |
| `thinking`                    | `signal-thinking` | Pulse + `shimmer` on the Step title.                                                          |
| `streaming`, `executing`      | `signal-running`  | Pulse; caret for streamed text.                                                               |
| `awaiting`                    | `signal-awaiting` | Pulse; the Approval and Question prompts are the only elements that MAY use a colored border. |
| `succeeded`                   | `signal-success`  | Still dot.                                                                                    |
| `failed`                      | `destructive`     | Still dot.                                                                                    |

RunState is `"idle" | "queued" | "thinking" | "streaming" | "executing" | "awaiting" | "succeeded" | "failed" | "cancelled"`.

### Requirement: Backend status MUST be mapped to RunState once at the data boundary

Backend status MUST be mapped to `RunState` once, at the data boundary, and components MUST NOT derive status from booleans.

#### Scenario: Adding a new agentic component

- **WHEN** a new component needs to show run status
- **THEN** it consumes the boundary-mapped `RunState` prop and contains no boolean-derived status logic

### Requirement: Status MUST pair color with an icon or text label

Status MUST pair color with an icon or text label.

#### Scenario: Rendering a failed run without color perception

- **WHEN** a run is in the `failed` state
- **THEN** the still dot of the `destructive` token is accompanied by an icon or text label, so the state is legible without color

### Requirement: Terminal states stop every ambient loop on the element

Terminal RunStates (`succeeded`, `failed`, `cancelled`) SHALL stop every ambient loop (pulse, shimmer, caret, glow) on that element.

#### Scenario: A streaming turn succeeds

- **WHEN** a turn reaches `succeeded`
- **THEN** its pulse, shimmer, and caret all stop and only the still success dot remains

### Requirement: Animation uses the Motion package under LazyMotion, and `framer-motion` MUST NOT be added

The animation library SHALL be Motion for React (package `motion`) and `framer-motion` MUST NOT be added; `Providers` SHALL mount `MotionProvider` with `LazyMotion features={domMax}` plus `MotionConfig reducedMotion="user"`; components SHALL use `import * as m from "motion/react-m"`, with helpers (`AnimatePresence`, `LayoutGroup`, `useReducedMotion`, `stagger`) from `motion/react`.

#### Scenario: Checking a component's animation imports

- **WHEN** a component animates
- **THEN** it imports `* as m` from `motion/react-m` under the mounted `LazyMotion` provider, and no `framer-motion` dependency exists

### Requirement: All timing comes from `lib/motion.tsx` tokens, with no raw numbers elsewhere

All timing SHALL come from `lib/motion.tsx` and raw numbers in `transition` props SHALL NOT appear elsewhere, using the tokens in the table below.

#### Scenario: Reviewing a new transition

- **WHEN** a `transition` prop is written in any component
- **THEN** its values are `lib/motion.tsx` tokens and no raw duration or spring number appears outside that file

| Token                                 | Value                                                   | Use                                    |
| ------------------------------------- | ------------------------------------------------------- | -------------------------------------- |
| `duration.instant`                    | 0.08s                                                   | Hover and press feedback.              |
| `duration.fast`                       | 0.15s                                                   | Exits, menus, icon swaps.              |
| `duration.base`                       | 0.24s                                                   | Default enter.                         |
| `duration.slow`                       | 0.4s                                                    | Ceiling for any non-ambient animation. |
| `ease.out` / `ease.in` / `ease.inOut` | `[0.16,1,0.3,1]` / `[0.7,0,0.84,0]` / `[0.65,0,0.35,1]` | Enter / exit / on-screen move.         |
| `spring.snap`                         | visualDuration 0.2, bounce 0                            | Indicators, Tab open/close.            |
| `spring.settle`                       | visualDuration 0.35, bounce 0.15                        | Steps and messages entering.           |
| `spring.layout`                       | visualDuration 0.4, bounce 0.1                          | Composer dock, reorder.                |
| `stagger.step` / `stagger.max`        | 0.04s / 8                                               | Cascades; total ≤ 0.32s.               |

### Requirement: Only opacity, transform, small blur, and clip-path animate; size and position use `layout`

Animations SHALL use `opacity`, `transform`, `filter: blur()` ≤ 4px, and `clip-path` only, and size and position changes SHALL use `layout`; enter offsets SHALL be `y` ≤ 6px and `scale` ≥ 0.98, and exits SHALL use `transitions.exit` and never block input.

#### Scenario: A panel entering and a list reflow

- **WHEN** a message enters with a small rise and Rows reorder after it
- **THEN** the enter animates opacity/transform within the offset bounds while the reorder uses `layout`, and an exit never blocks input

### Requirement: Tab, settings-page, Home, and theme navigation is instant and MUST NOT animate the Panel

Switching Tabs, switching settings pages, opening Home, and theme changes SHALL be instant, and they MUST NOT animate the Panel content.

#### Scenario: Switching Tabs rapidly

- **WHEN** the user clicks through Tabs and settings pages
- **THEN** each destination renders immediately with no Panel-content animation (Tab open/close chrome motion aside)

### Requirement: Content present at load renders with `initial={false}`

Content present at load (history, restored Tabs) SHALL render with `initial={false}`; only content arriving while the user watches SHALL animate, with the empty Session wordmark's boot as the only exception.

#### Scenario: Reloading a chat with history

- **WHEN** a Session with existing messages reloads
- **THEN** the history renders without enter animations, while a newly arriving Step animates in

### Requirement: Ambient loops are CSS keyframes with a reduced-motion fallback, following the motion patterns

Ambient loops (pulse, shimmer, caret, Session glow) SHALL be CSS keyframes with a `motion-reduce:` fallback, and every animation SHALL map to one of the patterns in the table below.

#### Scenario: A token streams into an existing turn

- **WHEN** a streamed token appends to text already on screen
- **THEN** only the new item reveals (Append) and existing items do not re-animate, and any ambient pulse stops on terminal states and under reduced motion

| Pattern                     | Trigger                                   | Implementation                                                                                                               |
| --------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Tab open/close**          | Tab added or removed                      | `AnimatePresence mode="popLayout"` + `layout`, `spring.snap`; siblings reflow.                                               |
| **Reveal**                  | Step, message, or Row arrives             | `variants.reveal`.                                                                                                           |
| **Append**                  | Streamed line or token                    | Only the new item reveals; existing items never re-animate.                                                                  |
| **Swap**                    | Approval gate → outcome                   | `AnimatePresence mode="popLayout"`, `variants.swap`.                                                                         |
| **Reflow**                  | Composer docks, Rows reorder              | Shared `layoutId` or `layout`, `transitions.layout`.                                                                         |
| **Indicator**               | Active segment changes inside one control | Shared `layoutId`, `spring.snap`.                                                                                            |
| **Pulse / Shimmer / Caret** | Active RunState                           | CSS, per the RunState requirement.                                                                                           |
| **Hover reveal**            | Pointer enters/leaves an assistant turn   | Actions fade with `transitions.enter`/`exit` (`x` 4px, blur 2px); the details beside them move with `layout`, `spring.snap`. |
| **Ambient**                 | Empty Session only                        | `SessionAmbient`, CSS drift ≥ 12s per cycle.                                                                                 |
| **Wordmark**                | Empty Session mount; cursor proximity     | `RadiumWordmark`: `cascadeDelay` + `spring.settle` boot, `transitions.enter` charge fade, `spring.snap`-smoothed proximity.  |

### Requirement: Screens are composed from `@/components/ui` and shadcn registry chat parts, never the legacy AI Elements copies

Base components SHALL come from `@/components/ui` (shadcn/ui, `radix-rhea`) and chat parts from the shadcn registry (`message`, `bubble`, `trace`, `marker`, `code-block`, `attachment`, `message-scroller`, `questionnaire`); AI Elements patterns SHALL be composed from those parts in the app's own components, and the legacy AI SDK Elements copies SHALL NOT be reinstalled.

#### Scenario: Adding a new chat part

- **WHEN** a developer needs a registry chat part that is not yet present
- **THEN** it is added via `bunx --bun shadcn@latest add @shadcn/<name>` and composed in the app's own components, rather than reinstalling the legacy AI Elements copies

### Requirement: New screens are built from harness primitives instead of restyled raw markup

New screens SHALL be built from the harness primitives in `apps/web/src/components/harness/` (`ProjectTile`, `GroupList`/`Row`/`RowBlock`/`Tag`, `PageHeader`, `SideColumnLayout`/`SideColumnItem`/`SideColumnSearch`/`SideColumnSection`, `StripTab`/`TabEars`) — workspace Settings pages via `WorkspacePageHeader` (`components/settings/`), model pickers via `ModelList` (`components/models/`) — instead of restyling raw markup.

#### Scenario: Building a new entity list screen

- **WHEN** a developer builds a new list screen
- **THEN** it composes `GroupList`/`Row`/`Tag` (and `PageHeader` where a title belongs) instead of hand-styling raw markup

### Requirement: After `shadcn add`, the stray `cn` import and dependency are removed

After `shadcn add`, any `import { cn } from "cn"` SHALL be rewritten to `@/lib/utils` and the stray `cn` npm dependency some registry items add SHALL be removed.

#### Scenario: Reviewing a freshly added registry component

- **WHEN** a `shadcn add` result is committed
- **THEN** it imports `cn` from `@/lib/utils` and `package.json` has no stray `cn` dependency

### Requirement: Agentic primitives set `data-slot`, accept `className`, and forward props

Agentic primitives (`apps/web/src/components/agentic/` — `AgentStatus`, `StreamingText`, `TerminalLog`) SHALL each set `data-slot`, accept `className`, and forward props.

#### Scenario: Styling an agentic primitive from a call site

- **WHEN** a call site passes `className` and extra props to `TerminalLog`
- **THEN** the primitive renders its `data-slot`, applies the layout class, and forwards the remaining props to its root element

### Requirement: Variants carry appearance; `className` is for layout only

Appearance SHALL be expressed through variants, and `className` SHALL be reserved for layout.

#### Scenario: A button needs a different appearance and position

- **WHEN** a developer restyles a button's look and placement
- **THEN** the look comes from a variant (or a new variant) and `className` carries only the layout classes

### Requirement: The review checklist gates every screen

Every screen SHALL pass the review checklist in the list below before it lands.

#### Scenario: Reviewing any screen against the checklist

- **WHEN** a screen is reviewed
- **THEN** it renders inside the harness Window (or is a documented `bare` route) using only semantic tokens, with no hero, eyebrow, tagline, stat strip, gradient, or added shadow on a product screen; one screen title at `text-base` with Group lists and Rows at the geometry table's values; Machine text, and only Machine text, in mono; every status via `RunState` pairing color with a label or icon; every animation mapped to a motion pattern using `lib/motion.tsx` tokens with instant navigation; ambient loops stopping on terminal states and under reduced motion with the glow only in the empty Session; and light and dark both checked with the layout working at 360px width

1. The screen renders inside the harness Window (or is a documented `bare` route) and uses only semantic tokens.
2. No hero, eyebrow, tagline, stat strip, gradient, or added shadow on a product screen.
3. One screen title at `text-base`; lists use Group lists and Rows with the geometry table's values.
4. Machine text, and only Machine text, is mono.
5. Every status uses `RunState` and pairs color with a label or icon.
6. Every animation maps to a motion pattern and uses `lib/motion.tsx` tokens; navigation is instant.
7. Ambient loops stop on terminal states and under reduced motion; the glow exists only in the empty Session.
8. Light and dark checked; layout works at 360px width.

### Requirement: The Agent picker offers sandbox forms only where defined and available

The Agent list SHALL show a `<Name> · Sandbox` entry for each ACP definition declaring a sandbox backend (plus Gateway+sandbox only where offered), distinct from the host entry. Entries the chosen Worker cannot honour SHALL be labelled unavailable with the fixed reason, never enabled as host-equivalent. The built-in entry is unchanged.

#### Scenario: Sandbox entry appears only for sandbox-capable definitions

- **WHEN** an agent definition declares a sandbox backend and the owner opens the Agent list for a draft
- **THEN** both the plain entry and the `· Sandbox` entry appear, and host-only definitions show no sandbox entry

#### Scenario: Unavailable sandbox entry says why

- **WHEN** the chosen Worker reports no supported `sbx` and the owner views the Agent list
- **THEN** sandbox entries are labelled unavailable naming the missing capability, and selecting one is not silently replaced by the host entry

### Requirement: The Worker section carries the native execution target

For a built-in draft or saved chat, the Worker section SHALL offer Host / Sandbox beside the Worker choice; Sandbox SHALL be labelled unavailable when no Worker is picked or the Worker reports no supported sandbox. The choice stages in the draft selection, persists on the chat, restores/discards with other draft choices, and is server-read for saved chats. ACP sessions show no target choice.

#### Scenario: Draft choice survives reload, workspace switch discards it

- **WHEN** the owner picks a Worker with Sandbox execution in a New session, reloads, then switches workspace
- **THEN** the draft still shows Sandbox after reload and no longer shows it after the switch

#### Scenario: Saved native chat flips between turns

- **WHEN** the owner changes the execution target in a saved built-in chat's Session controls
- **THEN** the new target applies from the next turn and the Session context reflects the Worker as before, with no Project or Agent change

### Requirement: Containment copy matches the signed backend

Approval prompts and picker labels SHALL state the containment the signed selection actually promises: sandbox execution as inside a Docker Sandbox on the named Worker, host execution as on the Worker host under path-policy confinement (explicitly not a sandbox). A Read-grant confirmation for a sandbox target SHALL name the sandbox. Copy SHALL NOT describe host tools, sandbox Bash state retention, or preview computation in terms the backend does not provide.

#### Scenario: Approval names the sandbox

- **WHEN** a Bash approval is presented for a sandbox-target chat
- **THEN** the prompt states the command runs inside a sandbox on that Worker, and the same prompt for a host-target chat states it runs on the host and is not sandboxed

### Requirement: Inspect and reproduce requests

The Playground SHALL support structured and raw JSON editing, copying the request, virtual command and response, and inspecting probabilities and vector previews with existing harness controls.

#### Scenario: Reproduce a request

- **WHEN** an owner edits valid JSON and copies the virtual command
- **THEN** the command represents the edited request and invalid edits block sending

#### Scenario: Recreate the request with curl

- **WHEN** an owner activates Copy curl command at the bottom of the editor
- **THEN** the clipboard holds a curl call against the operation's equivalent HTTP endpoint carrying the current body and a bearer API-key placeholder, and an invalid draft offers no curl

### Requirement: Playground is an owner-only Tab at /playground

The Playground SHALL be its own Window screen at `/playground`, entered from a New Session draft or from Home's Playground list, held by a single Playground Tab in the Tab strip, and SHALL NOT be a mode of a Session Tab or appear in Settings.

#### Scenario: Leaving and returning keeps the experiment

- **WHEN** an owner edits the workbench, switches to another Tab, and returns to the Playground Tab
- **THEN** the same editor, operation, Temporary state and response are still there, and no request was reissued

#### Scenario: One Playground Tab

- **WHEN** the owner opens `/playground` again from a draft, from Home, or from a saved generation
- **THEN** the existing Playground Tab is focused instead of a second one appended, and its close control behaves like any other Tab's

#### Scenario: Discover Playground

- **WHEN** an owner hovers over or keyboard-focuses the circular terminal button on a New Session draft
- **THEN** it expands to show “Playground” and returns to the icon when neither hovered nor focused, and activating it navigates to `/playground`

#### Scenario: Return to an unsent draft

- **WHEN** an owner leaves `/playground` back to their New Session Tab
- **THEN** the same Tab contains the original draft and choices without creating a chat

#### Scenario: Member opens the Playground directly

- **WHEN** a workspace member opens `/playground` directly
- **THEN** an owner-only notice replaces the workbench, with no editor, history or run

### Requirement: Playground workbench fills the Panel without a REST-client bar

The workbench SHALL fill the Panel — a title and operation toolbar above the request editor and response inspector side by side, stacked on narrow screens — without the empty-Session ambient or wordmark. The equivalent HTTP method and path SHALL NOT be presented as a REST-client bar; at most the path appears as a quiet Machine-text note in the response footer. JSON and model IDs SHALL be Machine text, and errors SHALL appear verbatim within display bounds.

#### Scenario: Edit a request

- **WHEN** an owner opens `/playground`
- **THEN** one full-Panel workbench holds the operation controls, request editor and inspector without a history rail, with the inspector below the editor on narrow screens

#### Scenario: Selectors drive the workbench

- **WHEN** an owner opens the operation selector
- **THEN** the live operations are selectable and the planned operations below them are listed disabled with icons and Planned tags, and the editor selector switches the left pane between Parameters and JSON

#### Scenario: Toolbar reads as one row

- **WHEN** an owner views the Playground toolbar at a wide window
- **THEN** the way back and the operation selector lead, the wordmark with its Experimental tag centers, and New generation and Temporary trail on one row, with the returning controls drawn as ghost pills at the selectors' height rather than bordered buttons, and their labels expanding on hover or focus without covering the wordmark

#### Scenario: Toolbar wraps on narrow windows

- **WHEN** the window is too narrow for the row
- **THEN** the wordmark takes the first line and the controls share the next, and neither expanding label pushes past the toolbar's edges

### Requirement: Playground results are presented visually, not as raw JSON

The response pane SHALL present typed, visual results — a vector map for embeddings, the state text with extracted spans highlighted for extractions, and probability bars for decisions — and SHALL NOT render a raw JSON response pane. Copying the response and the verbatim error message SHALL remain available.

#### Scenario: Embeddings render as a vector map

- **WHEN** an embeddings call returns vectors
- **THEN** the pane shows them as a map (dimensions across, vectors down; hue for sign, shade for magnitude, values on hover) and notes any sampling past the display caps, instead of a list of numbers

#### Scenario: Extraction spans light up in the state

- **WHEN** extraction answers carry spans into the state text
- **THEN** those spans are highlighted in the state beside each field's value, confidence and null probability

#### Scenario: Errors stay readable without the JSON pane

- **WHEN** a call returns an error envelope
- **THEN** its message appears verbatim in the response pane

### Requirement: Cloud sessions and temporary generations

The Playground SHALL retain successful non-temporary runs on the Radium server by user and workspace and allow opening, editing, rerunning and deleting them. Temporary runs SHALL stay out of history and disappear on leaving Playground. Storage failures SHALL leave the live response available.

#### Scenario: Find a generation on Home

- **WHEN** an owner selects Playground on Home
- **THEN** they can search their workspace's saved generations by title, operation or model, open one on the `/playground` screen or delete it from Home

#### Scenario: Review before rerunning

- **WHEN** the owner opens a saved generation
- **THEN** its original request and response appear without making another call until the owner sends again

#### Scenario: A temporary experiment

- **WHEN** the owner sends with Temporary enabled and leaves `/playground`
- **THEN** reopening the Playground shows no history entry or restored payload for that run

#### Scenario: Switch workspace or account

- **WHEN** the owner switches user or workspace
- **THEN** the previous scope's history and active experiment are absent

#### Scenario: Owner runs a decisions question and reads raw answers

- **WHEN** the owner picks a decisions model, writes state and a choice question, and sends
- **THEN** the right pane shows the status, latency, usage, and the verbatim JSON answers in Machine text, while the typed winner and probabilities remain readable as ordinary Inter text beside it

#### Scenario: Reload discards playground input

- **WHEN** the owner reloads `/playground` mid-edit
- **THEN** the panes reset to empty defaults, demonstrating no draft was persisted in server state or the workspace

#### Scenario: Planned generation panes are honest placeholders

- **WHEN** the owner views the capability list before Image generation ships
- **THEN** Image, Video, STT, and TTS read as planned and disabled, with no sample output implying a working generator

#### Scenario: Toggle temporary mode in the toolbar

- **WHEN** the owner activates the expanding ghost pill in the Playground toolbar
- **THEN** the pill shows the pressed state and expands to name the action on hover or focus, without inserting text into the editor, and the next run is not saved

### Requirement: The Gateway Models page lists models, not providers

Settings → Gateway → Models SHALL list one row per model this workspace has registered or been offered, each row showing the lab logo, the lab name in gray, the model name, and the logos of the providers that offer it in this workspace, following the model selector's row shape. The Providers page remains the place for provider connections; unavailable models SHALL have muted, struck-through names with accessible Details.

#### Scenario: One row per model across providers

- **WHEN** a model is offered through two providers in this workspace
- **THEN** the page shows a single row for the model with both providers' logos, not one row per provider

#### Scenario: Model states are distinguishable

- **WHEN** the owner views models that are registered but unoffered, offered and available, and offered but marked unavailable by sync
- **THEN** the row shows one pair of standard input and output rates per million tokens from the first active offer (first saved offer if unavailable), plus context. Unknown rates are distinct from free rates.

#### Scenario: Browsing without discovery clutter

- **WHEN** an owner opens Models
- **THEN** Available Models combines registered and sync-assigned models in one visible list. Unregistered discoveries appear only in Add model.

### Requirement: The Authors popup governs every registration source

Model registration SHALL put an Authors popup at the top of the flow listing the distinct authors in the current candidate set with their logos; choosing authors filters the list, and each author identity MUST be confirmable or correctable (name, and a new author where the derived one is wrong) before registration submits. Cancelling the flow MUST register nothing.

#### Scenario: Correcting an unknown author before registering

- **WHEN** a candidate model's author was derived from an unfamiliar upstream prefix and the owner corrects the author name in the popup
- **THEN** the model registers under the corrected author and the uncorrected derived name is not stored for it

#### Scenario: Filtering by author

- **WHEN** the owner picks one author in the popup
- **THEN** only that author's models remain in the registration list

### Requirement: Registration starts from the model across all sources

Adding a model SHALL offer manual registration, models.dev browsing deduplicated per model with its offering providers shown, and provider discovery candidates, in one model-first flow. A pick alone writes nothing. The owner SHALL review provider choices before confirming any offers.

#### Scenario: Catalogue pick registers one model

- **WHEN** the owner picks a model offered by several models.dev providers and confirms registration
- **THEN** one catalogue model is registered and only offers confirmed in the provider step are added

#### Scenario: Discovery candidate registers like any other model

- **WHEN** the owner accepts a sync candidate whose upstream model is not yet in the catalogue
- **THEN** the model registers under the author shown for the candidate and becomes offerable through that provider

### Requirement: Provider screens show assignment, sync, and manual paths

Providers SHALL combine connection and credential management in one Row per connection. Only the Row’s overflow menu offers Sync now for supported enabled providers. Rows SHALL omit routine sync captions, timestamps and manual-only notices. Model Details SHALL retain availability, manual offer editing, removal and automatic management.

#### Scenario: Manage credentials alongside models

- **WHEN** an owner opens Providers or follows the former Credentials URL
- **THEN** each connection shows a green Available, red Unavailable or neutral Disabled indicator and the saved credential count where applicable
- **AND** selecting the status line or `Manage credentials` in the overflow menu opens the same connection’s credential dialog, including when no credentials are saved

#### Scenario: A provider loses its connection

- **WHEN** a provider has no enabled credentials or is disconnected
- **THEN** its status reads Unavailable, unless the workspace has switched it off, in which case Disabled takes precedence

#### Scenario: Assignment result after adding a provider

- **WHEN** an owner adds a provider with a native listing and registered models match it
- **THEN** the provider’s models dialog shows the assigned count and any candidate count, and those models are routable through the provider without further picking

#### Scenario: Listing-less provider leads to manual addition

- **WHEN** an owner opens a provider with no native listing
- **THEN** the view offers manual per-model addition as the way to add offers and does not claim a sync found nothing

#### Scenario: Sync failure is shown as a sync failure

- **WHEN** a manual or scheduled sync fails
- **THEN** the owner view shows the failure in the provider’s models dialog, and no model row changes state because of the failure

#### Scenario: Managing a provider's models

- **WHEN** an owner opens the models of a provider
- **THEN** a searchable dialog opens over Providers with only that connection’s offers, Details and a way to add offers from registered models; closing it returns to the same list without navigation
- **AND** the offer editor explains how syncing availability follows upstream listings and how to keep availability under manual control; model rows have no automatic-management switch

### Requirement: Add model uses a unified wizard

The wizard SHALL follow Model, Configure, Providers, Review. Models.dev supplies the preferred identity, metadata and price suggestions for overlapping models. All providers’ native discoveries remain searchable together, including models missing from models.dev. Distinct connections keep their own upstream IDs. Owners can correct the author, model ID, type, limits and per-provider prices, or enter a model manually when automatic lookup fails. Back retains edits; cancellation writes nothing.

#### Scenario: Choosing a model across listings

- **WHEN** two connections list a model found on models.dev and one also lists an unknown model
- **THEN** the picker presents the known model once with the models.dev defaults and both connections, plus the unknown model as an editable choice

#### Scenario: Reviewing access

- **WHEN** an owner configures a model and chooses which providers may serve it
- **THEN** review shows the choices before saving and Details exposes the per-model controls separately from the workspace-wide provider state and availability sync

#### Scenario: Browsing the workspace catalogue

- **WHEN** an owner opens Add model
- **THEN** only models available through enabled connected providers and only configured provider logos appear initially
- **AND** separate switches reveal unavailable models and unconfigured providers independently, including in search results
