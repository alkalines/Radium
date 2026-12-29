# Interface Design spec delta

## ADDED Requirements

### Requirement: Running subagents are monitored from the parent chat tray

The parent session SHALL show a subagent tray (above the Composer, beside the todo tray) listing each subagent with a typed `RunState`, role, model, elapsed time, and cost-so-far; entries SHALL update live via the invalidation feed with no size animation. Activating an entry SHALL open the subagent chat as a Tab; the tray SHALL show awaiting-approval and question-request states distinctly, and SHALL remain after the parent turn ends until dismissed or the subagent is opened and finished.

#### Scenario: Tray reflects live progress

- **WHEN** a subagent finishes while the parent Tab is open
- **THEN** its row transitions to completed with final cost without a reload

#### Scenario: Question-request is visible

- **WHEN** a subagent sends a question-request and main has not yet relayed it
- **THEN** the tray row shows the question-request state and the IRC panel carries the full text

### Requirement: A subagent chat is enterable with a way back

Opening a subagent chat SHALL render the normal session surface for that chat with a banner naming the parent conversation, role, and resolved model, and a Back action returning focus to the parent Tab (closing the subagent Tab only when the user closes it explicitly). Parent and subagent Tabs SHALL keep streaming independently while mounted hidden, per the Tab rules.

#### Scenario: Back returns to main

- **WHEN** the user activates Back in a subagent banner
- **THEN** the parent Tab becomes active with its stream intact and the subagent keeps running

### Requirement: The IRC panel shows coordination messages in context

The parent session SHALL offer an IRC panel listing coordination messages (sender agent, addressee, kind, relative time) with question-requests visually distinct, decrypted for the viewing chat; a subagent chat's panel SHALL show the messages involving that subagent. The panel SHALL NOT offer a user free-text send into a running agent's context (the user speaks to agents by entering their chats), and SHALL render at load with `initial={false}`.

#### Scenario: Panel is read-only for the user

- **WHEN** the user opens the IRC panel mid-run
- **THEN** messages are readable and no composer inserts text into an agent's stream

### Requirement: Subagent cost breakdown lives in the subagent UI

The tray row and the subagent banner SHALL show each subagent's model, steps, token totals, and estimated cost (with unknown/pending markers matching the main tracker), and the parent session's cost tracker SHALL include descendant totals with a breakdown affordance listing per-subagent cost. Figures SHALL use the same estimate semantics and formatting as the main Session estimate.

#### Scenario: Breakdown sums to the parent total

- **WHEN** two subagents have settled costs and the parent tracker is open
- **THEN** the breakdown lists both costs and the parent total equals parent plus descendants
