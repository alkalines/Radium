# Design

## Context

“Make this answer short” changes one reply. “Always put the verdict first” can justify a preference. A successful series of diagnostic steps may justify a skill, but neither statement grants permission to run commands.

Implement the [encrypted memory foundation](../add-encrypted-memory/design.md) first. Its [processing contract](../add-encrypted-memory/specs/memory-processing/spec.md) and [custom Skills contract](../add-encrypted-memory/specs/skills/spec.md) own recovery, encrypted packages, discovery and execution boundaries. After archival use their main specs. Learning contributes proposals to that library, not another storage format or catalog.

## Goals / Non-Goals

Make every proposed change traceable to evidence and reversible without rewriting a transcript. Keep review optional, bounded and separate from the answering model. No fine-tuning, external memory provider, new agent tools, direct model writes or unattended decryption.

## Decisions

### Inspiration and adaptations

| Reference | Design choice for Radium |
| --- | --- |
| [ChatGPT Dreaming](https://openai.com/index/chatgpt-memory-dreaming/) and [memory controls](https://help.openai.com/en/articles/8590148-memory-in-chatgpt) | Synthesize across sessions and account for time. Show underlying records as well as the profile, not only a summary. |
| [Claude topics and history](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context) | Merge related notes, distinguish current from historical claims and cite original chats. Do not implicitly cross Project boundaries. |
| [OMP Mnemopi](https://github.com/can1357/oh-my-pi/tree/main/packages/mnemopi) | Separate automatic recall, retention and periodic consolidation. Use cheap deterministic paths before model calls and scoped links instead of a mandatory graph service. |
| [Hermes review signals](https://github.com/NousResearch/hermes-agent/blob/main/agent/review_signals.py), [reviewer](https://github.com/NousResearch/hermes-agent/blob/main/agent/background_review.py) and [Learning Journey](https://hermesagent.com/docs/user-guide/features/memory#learning-journey-journey) | Separate preference and environment stores logically, review conversation and procedural experience on different signals, and show changes over time. Use a tool-free proposal rather than a fork with write authority. |
| [Hindsight](https://github.com/hindsightai/hindsight) and [Mem0](https://docs.mem0.ai/open-source/overview) | Separate retain, recall and reflection; extract selectively. Reflection reads linked facts and sources through existing retrieval, not a new standalone tool or a second paid reasoning call. |
| [Letta, Supermemory and provider tools](https://ai-sdk.dev/docs/agents/memory) | Separate core context from the larger archive and maintain a compact profile. Keep the store independent of providers, license quotas and a second agent runtime. |

These are design references, not runtime dependencies or claims about undocumented provider internals.

### Ownership and checkpoints

`packages/memory` owns the learning policy and browser scheduler. `packages/contracts` defines versioned candidate and signal envelopes. The host binds Chatroom's `LearningSignalPort` to the memory domain; approved procedures reuse the foundation's `CustomSkillPort`. Use the existing completed-turn transaction to enqueue `memory.review-due` via the platform outbox with opaque IDs only. Delivery coalesces pending work and emits the existing private `memory.changed` invalidation; it cannot authorize a read or start inference.

Extend `memory_processing` with independent fact and procedure cursors keyed by space, source Session lineage and review kind. Record a stable completed turn ID and the eligible interval so retries, resume and overlapping forks cannot count the same evidence twice. Capture tool iteration totals, not raw logs. A new user request preempts local review, not a committed checkpoint. Hold the cursor until all proposals, exclusions or an explicit no-change outcome are durably recorded. A pending human decision has its own lifecycle and does not stall unrelated review.

Add `memory_candidates` in the memory domain migration, with a unique per-space operation identity, base revision, state, expiry and sealed proposal. Keep accepted changes in canonical records and their revisions; use `memory_artifacts` for rebuildable topics and encrypted source-to-derivative links. Reuse the change feed plus sealed revision events for Learning Journey. Keep no independent plaintext activity ledger. On rejection retain only a sealed evidence exclusion, not the rejected text. Expire abandoned proposals through the foundation sweep. A forgotten source invalidates associated drafts, catalog revisions and history details through the same lifecycle fence.

### Scheduling and inference

```mermaid
flowchart TD
    A[Eligible completed turn] --> B[Fact and procedure counters]
    B --> C[Pending work]
    C --> D[Unlocked client selects evidence]
    D --> E[Deterministic maintenance]
    D --> F[Restricted inference when authorized]
    F --> G[Sealed proposals]
    E --> H[Reconcile against current records]
    G --> H
    H --> I[Human review when required]
    H --> J[Low-risk or no change]
    I --> K[Atomic decision and invalidation]
    J --> K
```

- **Micro:** start with five eligible user turns or ten tool iterations as independently configurable review thresholds. Flush eligible work at idle, Session switch, compaction or explicit Process pending. A save covers only its own evidence. Bound batches by the foundation limits and prefer the live reply over background work.
- **Light:** on unlock or idle, compare normalized duplicates within scope, expire temporary data, maintain links and dirty affected summaries. Never infer a contradiction from lexical similarity alone. Missing embeddings leave lexical grouping available.
- **Deep:** cluster changed facts by topic, subject, scope and time. Pass only that cluster plus relevant prior evidence through the restricted memory model. Separate concurrent facts about different machines. Keep exact dates, former values, causal decisions and qualifiers. Summaries are derived views, never new independent evidence. Skip unchanged clusters and defer when the user budget is exhausted. Re-evaluation creates a preview for selected uncertain records, never an archive-wide automatic rewrite.

All stages reuse client preparation, server execution and review ownership. Check consent and exclusions before assembling input, not just before saving output. A second device resumes from sealed results and committed cursors. Compare original source and algorithm revisions, output contract, selected evidence, live permissions and reviewer base at acceptance. A compatible older model result keeps its model identity. Incompatible or incomplete output returns the same evidence interval for fresh preparation under current settings, subject to retry and charge limits. No automatic escalation to the chat model.

### Evidence and decisions

The client assigns opaque source handles to bounded segments. The model returns a closed list of proposed actions with handles, supporting span offsets, proposed classification, claim, validity, confidence and relationship to an existing candidate. Reject unknown actions, out-of-bounds spans, mismatched quotes, unoffered IDs, oversized content and out-of-scope links. Derive the author, destination, epoch, effective model and permission state independently. Exact quotes prove presence, not interpretation.

Classify identity and preferences separately from environment facts, dated episodes and procedures. Keep working context transient. In automatic mode accept only unambiguous low-risk, directly stated user facts with verified support, no conflicting value and no sensitive category. Default to review. Route extrapolations and verified environment observations to review, discard unsupported guesses and block secrets before transmission as well as after generation. Treat model output and tool text as untrusted data. No text filter alone establishes safety; the normal approval system remains authoritative.

Deduplicate by normalized claim, subject, time and independent evidence. Apply narrow patches against reviewed revisions instead of replacing a topic wholesale. Preserve both sides of unresolved disagreement without presenting either as established. Explicit correction closes the former validity interval. Recompute affected derivatives, not unrelated notes. Usefulness controls promotion, not truth. Reserve pinned context first, disclose overflow and keep overflow searchable. Check current revisions again when approving, including from another device. Never silently apply a modified draft.

### Experience review and skill curation

For example, preserve engine-specific troubleshooting in separate references under one diagnostic skill. Show the original five packages, each proposed file, the checklist and estimated catalog cost before and after. Do not combine merely similar names, conflicting environments or different audiences.

Use verified outcomes, not a separate agent. Attach applicability, steps, pitfalls, verification and sealed source references to the draft. Generate only instructions, references and non-executable templates. Keep any existing scripts byte-identical on revision; skip automated merges involving executable resources and point users to the manual editor. Model-generated file names and contents pass the same package checks as imports. Never install files, edit project guidance or dispatch scripts during review.

On the existing Light pass, compare normalized complete manifests and eligibility within each audience. Track listing, load, verified success and confirmed failure separately by revision in sealed `skill_activity`. On Deep review, group related changed procedures by purpose, scope and environment. Prefer reuse, then revision, then consolidation over creating another entry. Present verified failures and changed prerequisites for review. Inactivity is a ranking signal, not evidence that a recovery procedure is obsolete.

Manual mode schedules no skill review. Assisted mode is the default when suggestions are enabled. Automatic housekeeping requires a separate opt-in with visible eligibility rules. Limit unattended actions to reversible suppression of byte-equivalent eligible generated copies or archival of generated versions with an active, explicitly approved successor. Never touch manual, imported, human-edited, pinned, published or Worker and system skills. If the retained version disappears, lift suppression only for an independently approved, still eligible copy. Never reactivate an archived or disabled version. Record the rule and reversal in Learning Journey.

Use the existing sealed candidate and operation receipt with all source IDs, base revisions, audience, evidence and exact proposed manifest. On approval lock sources in stable order and recheck eligibility, rights, pins, versions and resource availability. Commit the new active revision, superseded links, recoverable originals, invalidations and activity together. Rejection, interruption or conflicting edits leave the prior catalog intact. A confirmed undo checks current versions before restoring originals and retiring the merged version. Never resurrect deleted content; exclude its evidence from automatic proposals and invalidate dependent drafts. Remove unsupported suggestions on source loss and withhold affected derived content pending review.

## Risks / Trade-offs

- Plausible false synthesis → show supporting spans and uncertainty, protect explicit edits, test fabricated and circular evidence, allow abstention and rollback. Even an authorized inference endpoint can retain live input or return hostile text.
- Review fatigue or excessive cost → group related changes, disclose resource use, allow no-op, pause and manual processing, and enforce request, token and concurrency limits before dispatch.
- Distribution shifts across models → compare fixed, synthetic multilingual scenarios using [LongMemEval's evaluation categories](https://arxiv.org/abs/2410.10813). Measure supported extraction precision and recall, retrieval relevance, cross-session and temporal answers, correction accuracy, abstention, latency and token use against keyword-only recall. Separate deterministic acceptance tests from optional local-model scoring. Any unauthorized disclosure, unapproved skill activation or resurrection is a release blocker.

## Migration Plan

Require the foundation schema and lifecycle fences. Deploy additive candidate storage and handlers before enabling settings. Initialize cursors at opt-in, not at the beginning of existing history. Verify unchanged catalogs and ordinary chat with learning off. Roll back by disabling review triggers and housekeeping and fencing attempts. Retain approved custom packages, encrypted knowledge, export, deletion and provenance. Do not remove foundation tables or grant an old reader access to new record types.
