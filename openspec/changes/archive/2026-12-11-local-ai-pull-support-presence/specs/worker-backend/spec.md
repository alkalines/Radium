# Spec Delta

## ADDED Requirements

### Requirement: A returning Worker refreshes presence views without a reload

When a Worker's first presence report arrives after its presence key expired (it was offline past the online window), the server SHALL tell the workspace owner's open tabs to refetch the Worker list through the live invalidation feed, so presence views show the Worker online without a page reload. Steady-state heartbeats inside the window SHALL NOT announce.

#### Scenario: Offline then online again updates without F5

- **WHEN** a Worker is offline past the 60s online window, its presence views read offline, and it reconnects and reports presence
- **THEN** the owner's open tabs refetch the Worker list and show the Worker online, with no manual reload

#### Scenario: Steady-state heartbeats announce nothing

- **WHEN** a connected Worker reports presence every heartbeat while its presence key stays inside the window
- **THEN** no `workers.list` invalidation is announced for those reports, so tabs do not refetch on every beat

#### Scenario: Announcement carries no presence authority

- **WHEN** a presence announcement or refetch updates a view
- **THEN** it changes display state only: dispatch authorization still reads the Worker's enrollment and assignment fresh, never the announced presence

### Requirement: Worker-list surfaces refetch on the heartbeat cadence

Web surfaces reading the Worker list SHALL refetch it on the Worker heartbeat cadence, so a lost live announcement heals within one heartbeat interval instead of waiting for a reload.

#### Scenario: A lost announcement heals on the next poll

- **WHEN** a returning Worker's announcement never reaches an open tab (for example the tab was hidden past the feed's retention, or the announcement was lost)
- **THEN** the tab's next heartbeat-cadence refetch of the Worker list shows the Worker online anyway
