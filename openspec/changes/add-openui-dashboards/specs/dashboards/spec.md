# Dashboards spec delta

## Purpose

Dashboards are saved OpenUI programs that a chat model drafts and a person saves. They reload their data from the workspace's tools whenever someone opens them, without another model call. Each one has its own audience, and a chat's model can touch it only after a person who manages it allows that chat.

## ADDED Requirements

### Requirement: Creating a dashboard is the person's decision

A model SHALL only draft a dashboard. A dashboard SHALL exist only after a person who can open the chat saves the draft, or after their permission policy saves it for them, and that person SHALL be its creator. A new dashboard SHALL be Personal unless the person picks another audience while saving. Saving SHALL NOT allow any chat's model to edit it. Saving the same draft again SHALL open the person's existing dashboard instead of creating another.

#### Scenario: Draft not saved

- **WHEN** a model drafts a dashboard, the person's policy is Ask first and nobody saves it
- **THEN** no dashboard list shows it, it has no page, and the model is told that the draft is not saved

#### Scenario: Save with the default audience

- **WHEN** a person saves a draft without changing its audience
- **THEN** the dashboard is Personal, that person is its creator, and it opens at `/dashboards/{id}`

#### Scenario: Save twice

- **WHEN** the same person saves the same draft again
- **THEN** their existing dashboard opens and no second one is created

### Requirement: Each dashboard has its own audience

A dashboard SHALL have one audience: Personal (its creator only), Shared (its creator and picked workspace members) or Workspace (everyone in the workspace). Only that audience SHALL be able to list, open, refresh or use it. Opening a dashboard SHALL NOT grant access to any chat, and opening a chat SHALL NOT grant access to its dashboards. A dashboard the user cannot open SHALL answer the same way as one that does not exist. Dashboards SHALL NOT be available to signed-out visitors.

#### Scenario: Share a dashboard without its chat

- **WHEN** a creator shares a dashboard drafted in a personal chat with a workspace member
- **THEN** that member can open and refresh the dashboard, and still cannot open the chat

#### Scenario: Personal dashboard and the workspace owner

- **WHEN** the workspace owner lists dashboards or opens the address of a member's Personal dashboard
- **THEN** the list and settings page do not mention it, and the address reports that it is not available

#### Scenario: Person removed from a shared dashboard

- **WHEN** the creator removes a person from a Shared dashboard, or that person is removed from the workspace
- **THEN** that person can no longer list, open, refresh or use the dashboard

### Requirement: Dashboard content is end-to-end encrypted

Dashboard programs and titles SHALL be stored only in sealed form under a key that belongs to that dashboard, never as plaintext and never under a chat's key. After someone loses access, new revisions SHALL be sealed under a key that person never received.

#### Scenario: Revision after a removal

- **WHEN** a dashboard gets a new revision after a person lost access to it
- **THEN** the revision is sealed under a new key that was not shared with that person

### Requirement: Managers control a dashboard

A dashboard's managers SHALL be its creator and, for Workspace dashboards only, also the workspace owner. Only managers SHALL be able to rename, turn off, turn on, lock, unlock, delete or restore a dashboard, see its earlier revisions, or allow and remove chats. Only the creator SHALL be able to change its audience.

#### Scenario: Viewer cannot manage

- **WHEN** a person who can open a dashboard but does not manage it tries to rename, restore, turn off or delete it
- **THEN** the server refuses and the dashboard is unchanged

#### Scenario: Owner manages a workspace dashboard

- **WHEN** the workspace owner opens a member's Workspace dashboard
- **THEN** the owner can turn it off, rename, restore or delete it, and cannot change its audience

### Requirement: A chat's model asks before touching a dashboard

When a chat's model reads or edits a saved dashboard that the person who sent the turn has not allowed there, the call SHALL pause and ask that person, naming the dashboard and offering **Allow once**, **Always allow in this chat** and **Deny**. Any number of chats MAY be allowed. A turn whose sender does not manage the dashboard SHALL NOT ask, and the call SHALL fail as if the dashboard did not exist.

#### Scenario: First edit from a chat

- **WHEN** a manager asks a chat for a change to a dashboard it was never allowed to edit
- **THEN** the reply pauses on a prompt that names the dashboard, and nothing is read or changed until the manager answers

#### Scenario: Second chat

- **WHEN** a manager allows a second chat while another chat is already allowed
- **THEN** both chats' models can edit the dashboard on that manager's turns

#### Scenario: Sender does not manage the dashboard

- **WHEN** a chat member who does not manage the dashboard sends a turn asking to change it
- **THEN** no prompt appears, the call fails as if the dashboard did not exist, and nothing changes

### Requirement: Each answer has a clear reach

**Allow once** SHALL cover that dashboard until the current reply ends. **Always allow in this chat** SHALL cover that dashboard, in that chat, on that person's turns, until it is removed. **Deny** SHALL refuse that dashboard for the rest of the reply without asking again. An unanswered prompt SHALL allow nothing. The model SHALL NOT be able to answer a prompt or change an answer.

#### Scenario: Allow once

- **WHEN** a manager picks Allow once and the model reads and then edits the dashboard in the same reply
- **THEN** both calls run after one prompt, and the next reply asks again

#### Scenario: Always allow

- **WHEN** a manager picks Always allow in this chat
- **THEN** later edits to that dashboard on that manager's turns in that chat run without asking, and another manager's turn in the same chat still asks

#### Scenario: Deny

- **WHEN** a manager denies the prompt and the model tries the same dashboard again in that reply
- **THEN** the call fails without another prompt and the dashboard is unchanged

### Requirement: The prompt warns when a chat has other readers

When other people can open the chat, the prompt SHALL say that they will be able to see the dashboard's content in the reply.

#### Scenario: Personal dashboard in a workspace chat

- **WHEN** a Personal dashboard's creator is asked for permission in a Workspace chat
- **THEN** the prompt warns that everyone in the workspace can read what the reply shows of that dashboard

### Requirement: Managers can remove allowed chats

A dashboard's access controls SHALL list the chats that are always allowed and who allowed each one, and SHALL let managers remove any of them, with effect on the model's next call. They SHALL say that removing a chat does not change anyone's permission policy, and that locking stops every agent. A chat's name and link SHALL be shown only to people who can open it. Deleting a chat SHALL remove its permission and SHALL NOT change the dashboard.

#### Scenario: Remove a chat during a reply

- **WHEN** a manager removes an allowed chat while its model is working
- **THEN** the model's next call on the dashboard asks again

#### Scenario: Allowed chat deleted

- **WHEN** an allowed chat is deleted
- **THEN** the dashboard keeps its audience, revisions and other allowed chats

### Requirement: A permission policy can answer for the person

Each person's permission policy SHALL set creating dashboards and editing dashboards separately to **Ask first** (the default) or **Allow automatically**. With creating allowed, the draft of that person's finished reply SHALL be saved as a Personal dashboard without a click. With editing allowed, permission prompts on that person's turns for dashboards they manage SHALL be answered as Allow once.

#### Scenario: Default policy

- **WHEN** a person has never changed their policy
- **THEN** creating and editing dashboards both wait for that person

#### Scenario: Creating allowed

- **WHEN** a person who allows creating asks for a dashboard and the reply finishes
- **THEN** the dashboard is saved as Personal with that person as its creator, and the card links to it

#### Scenario: Only editing allowed

- **WHEN** a person allows editing but not creating
- **THEN** edits to dashboards they manage are saved without a click, and new drafts wait for Save

#### Scenario: Someone else's turn

- **WHEN** another person sends a turn in the same chat
- **THEN** only that person's own policy applies to it

### Requirement: The policy still asks when a chat has other readers

In a chat that other people can open, Allow automatically SHALL NOT answer prompts to read or edit a saved dashboard. The prompt SHALL appear with its warning, and the person MAY choose Always allow in this chat.

#### Scenario: Editing from a shared chat

- **WHEN** a person who allows editing asks for a dashboard change in a Shared or Workspace chat they have not allowed
- **THEN** the prompt appears with the warning about other readers

#### Scenario: Chat shared later

- **WHEN** a Personal chat becomes Shared or Workspace
- **THEN** the next dashboard call there asks, unless that dashboard is always allowed in the chat

### Requirement: The policy has limits

Allow automatically SHALL NOT open a locked or turned-off dashboard, change an audience, or approve a dashboard's mutations, Worker tools or any other prompt. It SHALL act only while the chat is open on one of the person's unlocked devices; otherwise prompts and drafts SHALL wait for the person.

#### Scenario: Locked dashboard and an allowing policy

- **WHEN** the model tries to edit a locked dashboard for a person who allows editing
- **THEN** the call fails and the dashboard is unchanged

#### Scenario: No open device

- **WHEN** a reply with a draft finishes while the person has no unlocked device showing the chat
- **THEN** the draft stays unsaved and its card offers Save

### Requirement: Managers can lock a dashboard against agents

Locking a dashboard SHALL remove every allowed chat and stop models from reading it, editing it or asking to, until a manager unlocks it. It SHALL take effect on the model's next call, including during a running reply.

#### Scenario: Locked dashboard

- **WHEN** a manager locks a dashboard and a chat then tries to edit it
- **THEN** the call fails without a prompt, and people in the audience can still open and refresh the dashboard

#### Scenario: Unlock

- **WHEN** a manager unlocks the dashboard
- **THEN** every chat has to ask again

### Requirement: Dashboards have a Home section and a page

Home SHALL offer a Dashboards section to every member, listing the dashboards the user can open, most recently updated first, with title, audience and creator, and filtered by Home's search. `/dashboards` SHALL open Home with that section selected. `/dashboards/{id}` SHALL open the dashboard in its own Tab, rendering its latest revision at full width with a refresh control. An empty section SHALL explain how to create a dashboard.

#### Scenario: Open from Home

- **WHEN** a member selects Dashboards on Home and opens a row
- **THEN** a Tab for that dashboard shows its latest revision and starts loading its queries

#### Scenario: Open the same dashboard again

- **WHEN** a user opens the address of a dashboard that already has a Tab
- **THEN** that Tab is focused and no second one opens

### Requirement: Dashboards can be turned off

Managers SHALL be able to turn a dashboard off and on. While it is off, nobody SHALL be able to run its queries or mutations, no model SHALL be able to read or edit it, and lists SHALL show it only to its managers, marked as off. Turning it on again SHALL keep its audience, allowed chats and revisions. Switching off the Dashboards tool set SHALL stop models from drafting and editing, and SHALL NOT stop saved dashboards from opening.

#### Scenario: Viewer opens a dashboard that is off

- **WHEN** a person in the audience who does not manage a dashboard opens its address while it is off
- **THEN** the page says the dashboard is turned off and runs no query

#### Scenario: Tool set switched off

- **WHEN** the Dashboards tool set is switched off for the workspace
- **THEN** saved dashboards still open and refresh, and no turn can draft or edit one

### Requirement: Workspace settings list the dashboards a user manages

Workspace settings SHALL have a Dashboards page that lists the dashboards the user manages, with their audience, number of allowed chats, and locked and on/off state, and offers the management actions that user is allowed. It SHALL NOT reveal the existence or number of dashboards the user cannot open.

#### Scenario: Owner opens the settings page

- **WHEN** the workspace owner opens the Dashboards settings page
- **THEN** it lists the owner's own dashboards and every Workspace dashboard, and gives no sign of other members' Personal or Shared ones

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

### Requirement: Every change is a new revision

Each save, edit, rename or restore SHALL save a new revision. A change SHALL keep the dashboard's address, audience and allowed chats, however much of the program it replaces.

#### Scenario: Complete redesign

- **WHEN** the model replaces every part of a dashboard
- **THEN** it is saved as a new revision of the same dashboard, with the same address and audience

### Requirement: A dashboard keeps a history of its changes

Every revision SHALL record what happened (created, edited, renamed or restored), who did it, when, and, for a creation or a model's edit, the ID of the chat it came from. Managers SHALL be able to read this history on the dashboard. Entries SHALL NOT be editable, and SHALL last as long as the dashboard. The history SHALL NOT store any of the chat's title or messages.

#### Scenario: Edit from a chat

- **WHEN** a chat's model edits a dashboard
- **THEN** the history shows an edit with the person who sent the turn, the time and that chat's ID

#### Scenario: Change made on the page

- **WHEN** a manager renames or restores a dashboard from its page
- **THEN** the history shows who did it and when, without a chat

### Requirement: History keeps the chat ID after the chat is gone

Deleting a chat SHALL NOT clear or change its ID in any dashboard's history. An entry SHALL link to its chat when the reader can open that chat, and otherwise SHALL show only the ID, in the same way for a deleted chat and for one the reader cannot open.

#### Scenario: Open the source chat

- **WHEN** a manager who can open the source chat clicks it in the history
- **THEN** that chat opens

#### Scenario: Source chat deleted

- **WHEN** the source chat has been deleted
- **THEN** the entry still shows its ID, without a link

#### Scenario: Source chat belongs to someone else

- **WHEN** the workspace owner reads the history of a Workspace dashboard that was edited from a member's personal chat
- **THEN** the entry shows that chat's ID without a link or title

### Requirement: Edits patch by name

An edit SHALL replace statements with the same name, add new ones, and remove the ones it deletes or that nothing on the dashboard uses any more, leaving the rest of the program unchanged. An edit that fails validation, or that was prepared from a revision that is no longer the latest, SHALL leave the dashboard unchanged.

#### Scenario: Partial edit

- **WHEN** the model edits only a dashboard's chart
- **THEN** the new revision has the changed chart, and the other components are the same as before

#### Scenario: Remove a component

- **WHEN** the model redefines the layout without one of its charts
- **THEN** the new revision has neither the chart nor the queries only that chart used

#### Scenario: Dashboard changed during the turn

- **WHEN** a manager renames or restores the dashboard after a turn started, and that turn then edits it
- **THEN** the edit fails with an explanation and the manager's revision stays the latest

#### Scenario: Two chats edit at the same time

- **WHEN** two allowed chats edit the same dashboard from the same revision
- **THEN** the first edit is saved, and the second fails with an explanation instead of overwriting it

### Requirement: Managers can restore a revision

Restoring an earlier revision SHALL save it as the newest one.

#### Scenario: Restore

- **WHEN** a manager restores an earlier revision
- **THEN** the dashboard renders that revision as its newest one, and the revision it replaced stays in the history
