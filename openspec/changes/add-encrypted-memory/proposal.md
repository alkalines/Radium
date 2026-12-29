# Proposal

## Why

Switching models or opening a new Session loses useful context. People need a private library they can correct, search and carry between devices without giving a server or a machine running agent code the keys to their conversations.

## What Changes

- Add an independently usable Memory Library with encrypted personal, workspace and Project spaces, explicit publication, offline private edits, history, import, export and deletion.
- Extend Skills with encrypted multi-file custom packages that users can author, import, manage and load without learning, memory recall or a Worker. Limit catalog context, not library size. Keep scripts inert unless separately approved for a specific Worker execution.
- Supply a small stable profile and relevant records to eligible native chats. Offer cited history search and explicit saves through the existing harness, without additional standalone tools.
- Make keyword search work without inference. Add optional multilingual semantic recall, progressive history indexing and resumable index replacement.
- Coordinate bounded processing across disconnects, model changes and revocations. Keep the archive sealed and let an authorized device review results after the initiating device leaves.
- Exclude automatic learning and generated skills (the dependent `add-memory-learning` change), ACP ingestion, general Gateway personalization, document ingestion and unattended archive decryption.

## Capabilities

### New Capabilities

- `memory`: Library, scopes, revisions, deletion, synchronization and portable data.
- `memory-retrieval`: Private ranking, semantic generations and cited conversation search.
- `memory-processing`: Resumable work, model selection, compatibility and cancellation.

### Modified Capabilities

- `e2ee`: Independent memory recipients, recovery and rotation.
- `workspaces`: Membership and Project lifecycle effects on knowledge.
- `chatroom`: Context, consent, audience changes and client-mediated harness calls.
- `gateway`: Restricted inference destinations and dispatch checks.
- `telemetry`: Memory processing and context privacy.
- `skills`: Native packages, revision and resource lifecycle, bounded discovery, on-demand access and execution boundaries.
- `interface-design`: Memory Library, custom skill editor, Session controls and processing status.

## Impact

`packages/memory` owns storage, client engine and processing. `packages/contracts`, `packages/crypto` and `apps/web` carry the wire, key and UI changes. `packages/server` wires Chatroom, Gateway, Agent Runtime and Observability ports, migrations and platform outbox handlers. Add private invalidations, no new process, database, mandatory model or hosted account.
