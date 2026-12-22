# Dashboards spec delta

## Purpose

Dashboards are saved OpenUI programs that a chat model builds from a conversation. They reload their data from the workspace's tools whenever someone opens them, without another model call.

## ADDED Requirements

### Requirement: Dashboards follow their origin chat's audience

Every dashboard SHALL belong to the chat that created it. Exactly the people who can open that chat SHALL be able to see, refresh and use the dashboard. Only that chat's managers SHALL be able to edit, rename, restore or delete it. Deleting the chat SHALL delete its dashboards. Dashboard programs and titles SHALL be stored only in sealed form, never as plaintext.

#### Scenario: Personal chat dashboard

- **WHEN** a member creates a dashboard from a personal chat
- **THEN** only that member can list or open it, including when the workspace owner tries

#### Scenario: Chat deleted

- **WHEN** the origin chat is deleted
- **THEN** its dashboards disappear from every list and their pages report them unavailable

#### Scenario: Audience changes

- **WHEN** a shared chat's member is removed
- **THEN** that person can no longer open or refresh the chat's dashboards

### Requirement: Dashboards have a list and a page

The workspace SHALL list every dashboard the user can see, newest first, with its title and origin chat. Opening a dashboard SHALL render its latest revision full width, with a refresh control and a link back to the origin chat.

#### Scenario: Open from the list

- **WHEN** a user opens a dashboard from the list
- **THEN** the page renders the latest revision and starts loading its queries

### Requirement: Opening a dashboard reads live data without a model call

Opening or refreshing a dashboard SHALL run each of its queries against the workspace's tools as the viewer, and SHALL make no model request. Query results SHALL NOT be stored. A failed query SHALL show an error in place of its components while the rest of the dashboard renders.

#### Scenario: Refresh

- **WHEN** the viewer refreshes an open dashboard
- **THEN** every query runs again and the components show the new results without a model request

#### Scenario: One source fails

- **WHEN** one query's tool returns an error
- **THEN** only the components that depend on that query show the error

### Requirement: Queries can only read

A dashboard query SHALL run only tools whose server marks them read-only, and only on the workspace's MCP servers. Every query SHALL be treated as a request from the viewer with untrusted arguments. A query SHALL never let the viewer do more than running the same tool from a chat in that workspace. Worker tools SHALL NOT be available to dashboards.

#### Scenario: Write tool used as a query

- **WHEN** a dashboard program queries a tool that is not marked read-only
- **THEN** validation rejects the program, and the server refuses any direct request to run it as a query

#### Scenario: Tampered arguments

- **WHEN** a client sends a query for a tool or server the workspace does not allow
- **THEN** the server refuses it without contacting any tool

### Requirement: Mutations need the viewer's approval

A dashboard action that calls a write tool SHALL first ask the viewer to approve that one call, showing the tool's name and its arguments. A denied or dismissed approval SHALL run nothing. After a mutation succeeds, the dashboard SHALL refresh the queries the action names.

#### Scenario: Approved mutation

- **WHEN** the viewer clicks a button that runs a mutation and approves the prompt
- **THEN** the tool runs once as the viewer and the named queries refresh

#### Scenario: Denied mutation

- **WHEN** the viewer denies the prompt
- **THEN** no tool runs and the dashboard stays as it was

### Requirement: Edits patch by name and keep revisions

An edit SHALL replace statements with the same name and add new ones, leaving the rest of the program unchanged. Each successful create or edit SHALL save a new revision. An edit that fails validation SHALL leave the latest revision unchanged. Chat managers SHALL be able to restore any earlier revision, which saves it as a new revision.

#### Scenario: Partial edit

- **WHEN** the model edits only a dashboard's chart
- **THEN** the new revision has the changed chart, and the other components are the same as before

#### Scenario: Restore

- **WHEN** a chat manager restores an earlier revision
- **THEN** the dashboard renders that revision as its newest one, and the revision it replaced stays in the history
