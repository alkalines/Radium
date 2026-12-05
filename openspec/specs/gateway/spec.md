# Gateway

## Purpose

Model routing boundary: workspace providers, credentials, the model
catalogue, API keys, routing state, credential limits, ChatGPT
subscriptions, and the OpenAI-compatible HTTP surface. Connects
machines/model endpoints, providers, and accounts through a single endpoint;
distinguishes protocol adapter, model mapping, endpoint, credential/account,
and schedulable upstream.

## Requirements

### Requirement: The routable set has one definition

A provider is routable for a model iff it is enabled, not tombstoned
(`deleted_at` set means gone), offers the model, and has at least one enabled
credential. `resolveRoutableProviders`, `gateway.models.available`,
`/api/openai/v1/models`, and default/title-model validation MUST all use
this one condition.

#### Scenario: Tombstoned provider disappears everywhere

- **WHEN** an owner tombstones a provider
- **THEN** it is absent from `/v1/models`, from `gateway.models.available`, and completions to its models fail as unroutable

### Requirement: Routing state is advisory and atomic

Cursors, session affinity, and cooldowns SHALL live in Valkey
(`routing:{ws}:…`, one cluster slot per workspace) with TTLs replacing prune
crons. Pick/report use MGET + TypeScript policy + one Lua CAS write; after 8
conflicts the state write is dropped (fairness may suffer, availability never
does). The `recordedAt`/`dispatchedAt` rule is preserved.

#### Scenario: Cooldown after 429

- **WHEN** an upstream answers 429 for a credential/model
- **THEN** it enters cooldown, failover tries the next target, and the owner routing view shows the cooldown

### Requirement: API keys are hashed and revocation is immediate

Gateway keys SHALL be stored as SHA-512 hex (imported keys keep working).
Authentication is one indexed read joined with the workspace, so revocation
or workspace archival applies on the next call. Legacy `keys`/`balances`
paths do not exist.

#### Scenario: Revoked key refused on next call

- **WHEN** a key is revoked and a completion is attempted with it
- **THEN** the call is refused without contacting any upstream

### Requirement: OpenAI-compatible routes speak the wire format

`POST /api/openai/v1/chat/completions` (JSON + SSE) and
`GET /api/openai/v1/models` SHALL serve third-party clients. Configuration
errors answer `{ error: { message, code, status } }` with 404 (unknown model)
or 400 (no provider/credential, unsupported tier/mode); an aborted client
request answers 499. The server MUST NOT retry after emitted stream output
or repeat side-effecting work without an explicit policy.

#### Scenario: JSON and SSE both record usage

- **WHEN** a completion runs in JSON mode and another in SSE mode against a fake upstream
- **THEN** each inserts exactly one usage row and the SSE stream commits only on the winning attempt's first payload

### Requirement: Usage recording is one statement per completion

`recordCompletion` SHALL be a single CTE statement (model by slug, credential
only if it still exists, reported/served-quote/estimated cost,
`budget_pending_at` when the credential has a budget). Usage/cost records
are operational estimates, never prepaid charges.

#### Scenario: Deleted credential still settles

- **WHEN** a credential is deleted while its completion is in flight
- **THEN** the usage row is recorded without the credential and without failing the response

### Requirement: Credential limits are polled and evented

`credential_limits` meters SHALL be recomputed by the limits poll task
(~1 minute for budgets), with limit events recorded through the same seam
that notifies the owner. Only `insertCredential` creates limit rows;
imported credentials gain theirs at import time.

#### Scenario: Budget meter recomputes after poll

- **WHEN** usage pushes a credential over a budget threshold and the poll task runs
- **THEN** the meter is recomputed and a limit event exists for the owner

### Requirement: Credentials are write-only and masked

Credential secret values SHALL live in the Secret Store, read by routing only
for the single picked credential. Clients see metadata and masked previews
only; authors/models catalogue rows are global and insert-only from imports —
a workspace cannot rewrite another workspace's metadata.

#### Scenario: Member cannot read a secret

- **WHEN** any client (owner included) requests a credential's secret value
- **THEN** no value is returned (metadata/preview only), while routing still decrypts the picked credential server-side

### Requirement: ChatGPT subscriptions are encrypted sessions

Subscription sessions SHALL be Secret Store rows under
`subscription:openai-codex` (encrypted at rest), expiring reads as absent and
prunable hourly. The routes require the optional `LWC_SECRET` (503 without
it) and cookie-session ownership of `?workspace=`.

#### Scenario: Expired session reads as absent

- **WHEN** a stored subscription session passes its expiry
- **THEN** subscription calls behave as if no session exists
