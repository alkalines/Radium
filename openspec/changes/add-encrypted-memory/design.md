# Design

## Context

A phone can finish work started on a desktop without inheriting its login or giving a Worker the archive. The desktop submits one authorized batch, the server seals the answer to a verified memory recipient, and the phone opens it after checking current access. See [processing scenarios](specs/memory-processing/spec.md).

Chatroom already seals replies, mediates browser interactions and authorizes chat audiences. Dashboard revisions and `apps/web/src/lib/crypto/dashboard-keys.ts` demonstrate independently bound epochs. Neither chat membership nor a Worker Read grant authorizes a memory collection. The [E2EE purpose](../../specs/e2ee/spec.md) describes sealed storage; as with live generation, selected plaintext passes through the backend and chosen endpoint during inference. This is not end-to-end secrecy from the inference path.

## Goals / Non-Goals

Separate who stores records, who opens them and who computes over a selected batch. Keep a complete provider-free path. Do not build a second router, a plaintext server index, a permanently unlocked processor or an autonomous agent. [Learning](../add-memory-learning/proposal.md) consumes these contracts after this change lands.

## Decisions

### Ownership and dependency direction

- `packages/memory` exports pure record, retrieval, lifecycle and budget code, a browser-safe client engine and a separate server entry for authorization, schema and procedures. Client imports never pull in the database or host. `packages/contracts` carries bounded wire formats and `packages/crypto` reuses the existing identity, recipient and epoch machinery with distinct memory bindings.
- `apps/web` owns unlock state, synchronization, browser background threads, private indexes, approvals and the Library. Use Home rows, a Window Tab, Settings and existing Session trace details. Avoid a second shell or a plaintext client query cache.
- `packages/server/src/http/services.ts` binds `memory.*` session procedures, memory key procedures under `e2ee.*`, a Chatroom `MemoryPort` for turn eligibility and bounded interactions, a `SourceAccessPort` back to Chatroom for live evidence authorization, and `MemoryInferencePort` to Gateway. Dependencies cross domains through host adapters, not mutual package imports. Platform remains below all domains.
- Gateway resolves effective offers, checks agent-runtime machine status and supplies usage to Observability. Verify managed embedding registration through the actual endpoint, not just engine capability detection. Add the missing mapping where necessary; expose embedding-only models only to the embedding picker. No Worker task or management credential is a memory grant.

### Custom skills are packages, not profile entries

For example, a troubleshooting package can put a short checklist in `SKILL.md`, engine-specific notes under `references/` and an image under `assets/`. A user can edit one note without replacing the active checklist mid-upload. Manual, imported, duplicated, conversation-derived and learned describe origin, not different stores.

`packages/memory` owns a separate custom skill collection using space audiences, dedicated key bindings, quota, synchronization and revision checks. Do not tie its lifecycle to the recall switch or a memory reset. `packages/server` binds `CustomSkillPort` for Chatroom discovery, loading and single-resource requests and the platform blob adapter for opaque resources. `apps/web` owns the editor, package validation, encryption, previews and private ranking. The existing Skills selector, not a new agent tool, governs use. A workspace can prohibit custom skills without enumerating private names.

Store ownership, lifecycle and active pointers in `custom_skills`, sealed immutable manifests and parentage in `skill_revisions`, revision-to-blob references in `skill_resources` and sealed usage events in `skill_activity`. Keep names, descriptions, paths, origin, bytes, outcomes and evidence sealed. Reuse unchanged encrypted resources only inside a compatible audience and key binding. Authenticate each immutable object independently and bind its identity and path in the sealed manifest. On publication, preview all files, strip private provenance and reseal an independent copy for the new audience.

Validate directory and ZIP input before activation in the unlocked client. Normalize paths, reject collisions, links, traversal, unsupported types and nested archives, and cap file count, expanded bytes, individual reads and total package size. Enforce opaque size, count, ownership and quota independently at upload. Never trust file extensions or render active markup. Stage uploads under immutable IDs, resume missing parts and atomically advance the pointer only after all authorized references exist and the base revision still matches. Sweep abandoned uploads and unreferenced blobs via `memory.cleanup`, not files still used by a retained revision. Delete rights and revocation apply immediately even when physical cleanup is pending.

Resolve same-name precedence before ranking. On the unlocked device filter by scope and environment, prioritize pins, then combine topic, Project, exact and optional semantic matches, confirmed usefulness and recency. Start with a configurable 600-token custom metadata budget. Keep the ordered shortlist stable for the same request and authorized revision, with bounded updates on topic changes. Use `radium skills search` and `tools.skills.search` for eligible overflow. Bind each result to source, revision, audience and turn; check again on load and resource read. Omit private payloads from capture, traces and logs. Skill use is distinct from proof of success.

Treat scripts as inert data. For an explicit run, the unlocked client presents the exact bytes and execution parameters and binds a fresh single-use approval to the immutable revision, resource digest, arguments, environment, Worker, directory, host or sandbox and expiry. Recheck the active revision and Worker policy before dispatch through the existing sealed Worker Bash path. Verify the approved inputs at the Worker, transfer only approved material, and never relax sandbox requirements or allow a standing Read grant to substitute. Revocation blocks new dispatch; it cannot undo already executed commands.

### Durable model and confidentiality

Use the domain schema under `packages/memory/src/db/schema`, exported through the existing server migration entry. All identities use stable text IDs. The following are logical tables; indexes cover authorized space plus revision, claim expiry and unique operation scope.

| Tables | Data and reason |
| --- | --- |
| `memory_spaces`, `memory_key_grants` | Owner, workspace, optional Project, audience, roles, lifecycle fence, signed epochs and recipient wraps. Anchor the account profile in its personal workspace. |
| `memory_records`, `memory_revisions` | Current version pointer and immutable sealed revisions. Content includes classification, validity, supersession, pin, topic, evidence and provenance. |
| `memory_artifacts` | Sealed profile projections, snapshot references, vector chunks, coverage manifests and history segments, keyed by kind, generation and source version. |
| `memory_changes`, `memory_operations` | Per-space ordered deltas, deletion markers and mutation receipts. Bind identity, operation ID and payload fingerprint to a minimal outcome, not a second copy. |
| `memory_settings` | Per-user consent, processing limits, approved destination identities and revisions; seal presentation preferences and private exclusions. |
| `memory_processing`, `memory_attempts` | Checkpoints, stage ownership, attempt configuration, deadlines and short-lived sealed results. No reusable credentials or plaintext job arguments. |

The server sees sizes, timing, routing choices, ownership and opaque identifiers. Bind ciphertext to the memory purpose, space, record, revision and epoch using existing crypto conventions. Verify signer, recipient, roster and expected base under the existing workspace then space lock order. Never reuse the source chat key. Private wraps target the individual only. Shared space creator manages explicit readers and editors; workspace owner manages workspace-wide publication, not private or restricted spaces. Publish a previewed, independently encrypted copy with no private provenance. Display history exposure before adding readers. Rotate before new writes after audience shrink; rewrap retained history only to still-authorized recipients. Recovery uses the existing trusted identity flow, never a server escrow.

### Synchronization, deletion and access loss

On unlock fetch verified grants and a paged snapshot at a high-water cursor, then replay later deltas. Use a best-effort per-user `memory.changed` invalidation containing an opaque space and cursor only. Resume on reconnect, focus or invalidation; a cursor older than retained tombstones forces a full resync before replay. Private offline writes use a sealed browser queue with original base revision, account and stable mutation ID. Never turn a stale edit into an insert. Keep terminal deletion fences across receipt expiry; an old generation cannot recreate a reset space. Clear unlocked indexes on lock, logout or identity change. No offline shared reads or writes.

For source deletion or an audience change, bump a lifecycle fence synchronously in the owning transaction via a host-wired `MemoryLifecyclePort`. Invalidate the affected workspace's derived views conservatively rather than exposing a plaintext source graph. Keep chat-derived data in the source workspace; crossing a boundary requires a manual copy. Recheck source access for displayed evidence. An unlocked client walks sealed dependency references, drops unsupported claims and invalidates affected artifacts, results and queued work before reopening them. Block stale generations until reconciliation commits. Keep encrypted exclusions for forgotten source spans and a reset watermark to prevent backfill resurrection. Purge prior payloads, including revisions and derived copies, not just list entries.

Use the existing `chat.deleted` and `workspace.member-removed` events for cleanup alongside synchronous denial. Enqueue `memory.cleanup` transactionally for Project, space, account and retention cleanup; `memory.sweep` reaps expired claims and sealed results. Jobs carry opaque references only. Membership checks precede every read, lease and commit, even if delivery of cleanup is delayed. A shared audience cannot expand by copying old private context into a fork.

### Context and search

Borrow [Hermes's bounded snapshot and session search](https://hermesagent.com/docs/user-guide/features/memory), not its plaintext files or storage limit. Start with 200 profile, 150 environment and 250 Project tokens frozen per eligible Session, then up to 500 relevant facts and 250 historical tokens near the current turn. Scale down for small models, leave unused budget empty and cap explicit searches cumulatively per turn. Store sealed references and revisions, not immutable copies of forgotten facts. Deduplicate updates by revision and turn across retry/resume. Security invalidation takes priority over prefix reuse. Keep context outside authored messages, titles and privileged instructions. Warn that a paid chat model can bill extra prompt tokens even with local retrieval.

Combine [Mnemopi](https://github.com/can1357/oh-my-pi/tree/main/packages/mnemopi) lexical fallback and separate retrieval signals with [Supermemory](https://supermemory.ai/docs/self-hosting/overview) profile and hybrid search ideas. Filter by audience, mode, time and validity first. Merge exact identifier, lexical, optional semantic and temporal ranks by reciprocal rank, deduplicate by source and record, then favor confirmed, pinned, in-scope evidence with stable ID tie breaks. Apply a relevance floor before filling the budget. Do not count repeated retrieval as confirmation. Use client-side exact vector scoring initially; benchmark before considering an approximate index. Server vector or full-text indexes would expose private derivatives.

Fingerprint embedding model, revision or operator generation, query and document preprocessing, normalization and dimensions. Stage sealed chunks with a manifest and versioned cursor, replay concurrent changes, then compare-and-swap the active generation only at full coverage. Bind searches to a matching authorized query model. Retire abandoned and superseded chunks. History has independent opt-in, per-chat coverage and exclusions. Backfill progressively from authorized pages, search bounded original excerpts, then hydrate neighboring messages on demand. Follow [Claude's separate cited history search](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context), not silent transcript ingestion.

Use one command executor for `radium memory search`, `radium memory remember`, `radium history search` and `radium history read` with corresponding `tools.memory` and `tools.history` methods. Reuse the dashboard interaction pattern: bind sender, chat, turn, single-use request, action and expiry; seal replies to the live turn and never put plaintext on the bus. Check the same authority at both ends, including programmatic calls. Require a visible confirmation for explicit saves, show success only after commit. No available client means a bounded unavailable response, never an archive fallback. No delegation by default, including planned subagents. Suppress body capture for memory-bearing steps when safe redaction cannot be guaranteed, including tool continuations.

### Disconnect and model replacement protocol

```mermaid
stateDiagram-v2
    Pending --> Preparing: client claim
    Preparing --> Pending: expired or stale plan
    Preparing --> Running: server accepts bounded input
    Running --> AwaitingReview: sealed complete output
    Running --> Interrupted: uncertain execution
    Interrupted --> Pending: safe or approved retry
    AwaitingReview --> Reviewing: eligible device
    Reviewing --> AwaitingReview: claim expires
    Reviewing --> Pending: incompatible source or contract
    Reviewing --> Committed: atomic result and cursor
    Committed --> Pending: more work
```

Cancellation, revocation and permanent failure fence any nonterminal stage. Persist the job and independent monotonic client claim and server attempt generations in Postgres; Valkey only accelerates wakeups. Serialize acceptance against policy changes, establish server ownership before forwarding the transient input and detach execution from browser cancellation. Never enqueue plaintext. Stop dispatch if authorization changes before the actual send, including on redirects or retries. Do not pre-submit future batches. A restart with uncertain delivery enters Interrupted rather than starting another billable generation. Do not assume provider idempotency.

Pin the actual destination, versions and recipient at acceptance, not at job creation. Credential lookup stays in Gateway. An ordinary preference change invalidates preparation, not already authorized output. A change of endpoint behind the same slug requires new consent. Compare current policy, source versions, schema, epoch, active attempt and claim again under lock on commit. Seal only complete responses to the verified cross-device public recipient; recover the pending review from any authorized device. Discard stale results, reprepare eligible sources, and do not advance the checkpoint on rejection. Commit mutations, outcome receipt, progress and outbox atomically; check a matching receipt after current access validation but before rejecting an already-consumed claim. Once-only effects do not mean once-only inference.

Initial tunables: 60-second client claims renewed every 15 seconds, one background inference per user, at most 20 records and 8,000 input tokens per batch, model-specific execution deadlines, up to three safe retries starting at 30 seconds and 24-hour sealed result expiry. Apply byte limits and per-user storage quotas before accepting payloads. Expiry destroys the body, preserves progress and requires fresh cost consent for ambiguous paid work.

## Risks / Trade-offs

- Compromised inference endpoint → limit batches, pin destinations, disable body capture and tools, and treat output as untrusted. A malicious machine can record every live request it receives; it cannot fetch the archive through this protocol. A compromised unlocked client remains outside that guarantee.
- Offline data cannot be remotely erased → limit offline use to sealed private data, invalidate before reconnect use and explain local storage loss and already delivered answers. No claim of erasing independent exports or provider copies.
- Conservative invalidation delays recall → show reconciliation status and permit ordinary chat without memory. Test private chat visibility and generation resume with the existing chats, turn and dashboard integration suites; exercise key isolation alongside web dashboard key tests and preserve ordinary Gateway and capture behavior.

## Migration Plan

Deploy additive tables and server handlers before clients. Start with no grants, no background work and no historical indexing; create spaces lazily on consent. No importer or existing key format changes. To roll back, disable new claims and turn injection, fence active attempts, expire sealed outputs and keep compatible read/export/delete and access-loss handling until data is migrated or explicitly removed. Never roll back to a writer that bypasses lifecycle fences while memory is enabled.
