# Tasks

## 1. Memory domain, contracts and storage

- [ ] 1.1 Create the shared, client and server package entry points, workspace dependencies, check targets and domain maps. Typecheck each consumer and verify the web bundle excludes server adapters.
- [ ] 1.2 Define bounded encrypted records, settings, operations and processing envelopes in contracts. Test malformed, oversized, wrong-purpose and unknown-version payloads.
- [ ] 1.3 Add the domain schema, server exports, generated migration and quotas. Apply to fresh and populated test databases and verify preserved IDs, constraints, cursor ordering and no mutation of legacy data.
- [ ] 1.4 Wire session procedures, lifecycle ports and cleanup handlers at the host. Verify unauthenticated, API-key and machine identities cannot access memory procedures.

## 2. Encryption, audiences and lifecycle

- [ ] 2.1 Implement independent space recipients, grants, recovery and binding in crypto and web. Test forged audiences, cross-space substitution, locked state and opening from a recovered device.
- [ ] 2.2 Implement personal, workspace and Project visibility and editor rules in memory. Exercise creator, member, manager, unrelated owner and removed reader across list, detail, history and wrap reads.
- [ ] 2.3 Add explicit publication, audience previews, rewrap and rotation. Verify a second reader sees only approved material and a removed reader cannot open later revisions.
- [ ] 2.4 Connect chat changes, membership, archive, Project, workspace and account deletion to transactional fences and cleanup. Test immediate denial with outbox delivery paused and repeat cleanup safely.
- [ ] 2.5 Implement forget, reset, encrypted evidence exclusions and dependency reconciliation. Test offline resurrection, two-source removal, independent manual notes, prior versions and stale snapshots.

## 3. Synchronization and Library

- [ ] 3.1 Add revision checks, idempotent receipts, paged snapshot and delta procedures plus private invalidations. Test concurrent updates, reordered retries, payload mismatch, expired cursors and missed notifications.
- [ ] 3.2 Build the unlocked client engine, encrypted offline queue and account isolation. Test lock, reload, local storage failure, deletion before replay and loss of shared access.
- [ ] 3.3 Build Home, Window Tab and Library views with category, topic and scope filters, source and revision history, editing, pinning, restore and confirmed destructive actions. Exercise keyboard use, conflicts and sync status in a browser.
- [ ] 3.4 Add portable export confirmation and previewed import. Round-trip a private library and reject malformed data, duplicate overwrites, leaked keys and imported privilege claims.

## 4. Processing and routing

- [ ] 4.1 Implement settings, explicit effective-destination consent and the restricted Gateway adapter. Verify a replaced endpoint, redirect, unauthorized fallback and revoked Worker stop before dispatch while ordinary API requests stay unchanged.
- [ ] 4.2 Implement durable preparation and review claims, separate server ownership, budgets and sweep. Race two devices against real Postgres and Valkey, expire a claim and reject a late writer without losing batches.
- [ ] 4.3 Detach accepted inference from browser transport and seal bounded complete results to the verified recipient. Close the initiating tab, recover from another identity-authorized device and test expired and partial responses.
- [ ] 4.4 Implement attempt snapshots, cancellation, retry classification and atomic result receipts. Test model changes before dispatch, during inference, review and commit, including stale sources, epochs, withdrawal of consent and an ambiguous paid restart.
- [ ] 4.5 Exclude private bodies and raw errors from processing capture, logging and exports. Run telemetry tests with recording enabled and verify usage is settled once.
- [ ] 4.6 Expose processing, model and cost settings, progress, pause, recovery and cancellation. Verify disconnected, no-model, quota and permission states in the browser and document operator limits in the deployment runbook.

## 5. Retrieval and indexing

- [ ] 5.1 Implement local exact, lexical, temporal and hybrid ranking with scope-first filtering. Test identifiers, Portuguese and English paraphrases, stale facts, duplicates, irrelevant queries and unavailable embeddings.
- [ ] 5.2 Complete local embedding-only registration and end-to-end routing where missing. Exercise an actual authorized local embedding endpoint and verify the model is absent from chat choices.
- [ ] 5.3 Implement sealed generation manifests, resumable chunks, catch-up and atomic activation. Interrupt builds, change between equal-dimensional models twice, revoke the old endpoint and edit and forget records during cutover.
- [ ] 5.4 Implement independent staged chat indexing, coverage and cited browse, discovery, in-chat and surrounding reads. Test interruption, hidden sources, automated noise, revocation between search and opening, and deletion.

## 6. Chatroom and harness

- [ ] 6.1 Add independent controls and conversation modes, stable core snapshots, bounded additions and corrections. Test no-tools models, disabled system prompt, retry, compaction, cross-workspace consent, audience expansion and forks.
- [ ] 6.2 Bind the shared memory and history executor to virtual Bash and Code Mode. Exercise both against a browser interaction, checking per-turn limits, save confirmation, replay, disconnect, spoofed identity and refusal of bulk or privileged actions.
- [ ] 6.3 Render disclosure, citations and authorized per-turn context details. Test source loss, expired client requests and visibility in shared views, and verify supplemental text stays out of capture, titles and authored messages.

## 7. Native custom skills

- [ ] 7.1 Add contracts, custom collection schema, migration, grants, sealed activity and host ports. Verify a member without a Worker can manage private packages with recall off and that another member cannot read names, contents or history.
- [ ] 7.2 Implement sealed manifests, resource upload, quota and reference cleanup. Interrupt a multi-file upload, resume elsewhere, race a stale edit and verify the old package remains complete until atomic activation.
- [ ] 7.3 Add directory and ZIP import, duplication and export. Round-trip references, templates, images and inert scripts; reject links, ambiguous paths, unsupported types and oversized expansion.
- [ ] 7.4 Extend Skills with file editing, preview, revision comparison, pinning, enable, disable, confirmed restore, archive, publication and permanent deletion. Exercise these in the browser and verify independently published copies and retained blobs survive source deletion.
- [ ] 7.5 Integrate bounded discovery, overflow search on both harness surfaces and on-demand loading. Test large catalogs, pin overflow, lexical fallback, same-name collisions, scope changes and access loss between listing and resource read; preserve existing Worker and system discovery.
- [ ] 7.6 Bind one-time script approvals to immutable inputs and the existing Worker dispatch path. Test real approved execution, replay, changed bytes, arguments, environment, target, sandbox, expiration and revoked access without executing on the backend.
- [ ] 7.7 Verify deletion and rollback invalidate pending approvals, catalog, index and future context across devices. Check disabled-feature operation and that private names and resource bytes never appear in capture or logs.

## 8. Cross-domain verification

- [ ] 8.1 Run real two-device disconnect and takeover flows through authenticated HTTP and WebSocket boundaries, including backend and Valkey restarts, lost acknowledgements and no unlocked device. Confirm committed progress, no duplicate billing retries and no key disclosure.
- [ ] 8.2 Run affected package checks, focused host chats, turn, dashboard, skills, Gateway and telemetry suites, web tests and build, and strict OpenSpec validation. Verify disabled-feature behavior, staged rollout and rollback with retained encrypted data.
