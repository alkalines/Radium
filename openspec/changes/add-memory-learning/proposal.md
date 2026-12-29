# Proposal

## Why

A searchable library still leaves users repeating corrections and rediscovering successful procedures. Radium can review eligible work between turns without giving a background agent standing access to chats or executable tools.

## What Changes

- Build on [encrypted memory](../add-encrypted-memory/proposal.md). Implement and verify that change first; this change does not provide a second storage, consent or processing path.
- Add opt-in, evidence-backed retention, independent review triggers, deterministic maintenance and bounded background synthesis (Dreaming). Let users choose automatic low-risk retention or review every proposal.
- Maintain current and historical knowledge, topic summaries and a small profile. Make corrections, sensitive exclusions and re-evaluation survive model changes.
- Propose new or revised multi-file custom skills from verified outcomes. Review overlap, usefulness and obsolescence, offer reversible consolidation and retirement, and expose those decisions in Learning Journey. Keep activation, publication and permanent deletion under human control.
- Exclude model training, new standalone memory tools, automatic code installation, autonomous access to private archives, ACP ingestion and mandatory external inference.

## Capabilities

### New Capabilities

- `memory-learning`: Eligible evidence, retention decisions, incremental Dreaming, re-evaluation and experience review.

### Modified Capabilities

- `skills`: Generated drafts, exact-version review, consolidation, retirement and reversible housekeeping for native custom packages.
- `interface-design`: Learning controls, review diffs, provenance and Learning Journey.

## Impact

`packages/memory` owns the learning engine, sealed candidates and dependency tracking. `packages/chatroom` provides completed-turn signals and authorized skill loading; `packages/server` binds these ports. `apps/web` runs review and presents decisions. Reuse the first change's `packages/contracts`, crypto, processing jobs, restricted Gateway inference and content-free metrics. No additional service or credential is needed.
