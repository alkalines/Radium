# Telemetry spec delta

## ADDED Requirements

### Requirement: Subagent generations are attributed to the subagent chat and rolled into the parent

Subagent generations SHALL settle through the Gateway pipeline under the subagent chat, attributed to that chat with the parent's Project attribution so Activity totals include subagents exactly once. Parent cost reads SHALL include descendants with a per-subagent breakdown, propagating unknown/pending states. Privacy filtering SHALL treat subagents with their parent's visibility.

#### Scenario: Parent total includes subagents

- **WHEN** an owner opens Activity for a Project containing a parent chat with two settled subagents
- **THEN** the Project totals include both subagents' tokens and cost exactly once

#### Scenario: Breakdown attributes cost per subagent

- **WHEN** the parent chat cost is read with its breakdown
- **THEN** each subagent reports its own model, steps, and cost, and the parent figure is the sum including descendants

#### Scenario: Private parent's subagents stay filtered

- **WHEN** telemetry is read by the workspace owner for another member's personal chat with subagents
- **THEN** neither the parent nor its subagents appear in the results
