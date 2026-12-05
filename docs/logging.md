# Operational Logging

Radium now has a small, best-effort operational logging path. It is for
diagnosing application behavior, not for audit evidence, AI transcript storage,
or product analytics.

## Scope

- `packages/server/src/logging/server.ts` is the server helper (`logger`). Its sink is the
  server's console.
- `apps/web/src/lib/logging.ts` is the frontend helper. It submits a
  versioned envelope to `logging.ingest` (`packages/server/src/logging/router.ts`),
  which stores it in `log_events` for the session user and throws `TOO_MANY_REQUESTS` over the
  per-user limit; the helper swallows every failure.
- The provider logs one representative `app.loaded` event once the browser has a signed-in
  session. The broader module organization is documented in
  [observability and usage](observability.md).

There is no required hosted logging or analytics service, no PostHog integration,
and no logging environment variable. Events live in the deployment's own Postgres.

## Envelope

The shared contract in `packages/backend/src/logging/contract.ts` is version `1`:

| Field         | Meaning                                                                |
| ------------- | ---------------------------------------------------------------------- |
| `version`     | Contract version, currently `1`                                        |
| `level`       | `debug`, `info`, `warn`, or `error`                                    |
| `event`       | Stable operational event name                                          |
| `message`     | Optional short operational message, not a prompt or transcript         |
| `source`      | Runtime that emitted the event, such as `frontend`                     |
| `product`     | Product namespace, currently `radium`                                  |
| `timestamp`   | Client/event time; useful context but not trusted for receipt ordering |
| `metadata`    | Optional flat primitive fields for bounded, non-sensitive context      |
| `correlation` | Optional opaque `requestId`, `traceId`, or `sessionId` values          |

The row additionally stores `received_at` (the database clock) and `actor_id`, the Better Auth
user of the session. The browser has no identity field to provide and cannot choose the stored
actor.

## Limits And Privacy

The zod schema in `packages/contracts/src/logging.ts` enforces the envelope shape and these
bounds before persistence:

- Event names: 128 characters; source and product: 64 characters each.
- Messages: 512 characters.
- Metadata: 16 entries, 64-character keys, 256-character string values, and
  2,048 serialized JavaScript string code units (not a UTF-8 byte limit).
- Correlation values: 128 characters and restricted to opaque identifier
  characters.
- Total serialized envelope: 8,192 JavaScript string code units.
- Client timestamps cannot be negative or more than five minutes in the future.
- Authenticated ingestion is limited to 60 events per identity in a fixed
  one-minute window (Valkey limiter `logIngest`, `src/rate-limit/`).
- The procedure accepts the frontend source and `radium` product
  namespace only; additional sources should get separate server-owned entry points.

The default helpers do not include credentials, API keys, prompts, model input,
model output, transcripts, or user profile data. Sensitive-shaped metadata keys
are rejected. Callers must still keep free-form `message` values operational and
must not pass secrets or content explicitly. This logger is not a DLP or secret
scanner.

## Failure Behavior

- Unauthenticated ingestion is rejected.
- Shape-invalid input is rejected with `BAD_REQUEST`. Events outside the contract limits return
  `false` without a write; over the rate limit the call fails with `TOO_MANY_REQUESTS`.
- Insert failures are caught and answer `false`.
- Frontend submission is fire-and-forget and swallows rejection, so logging does
  not block navigation, rendering, or user actions.
- Backend console logging is wrapped as best effort as well.

## Boundaries And Limitations

Operational events are separate from Gateway telemetry (`telemetry_*` tables,
see [Gateway telemetry](Radium_Gateway/Telemetry.md)). Telemetry remains its own
opt-in feature, including its input/output recording controls. The new
events are not audit records and do not provide tamper evidence, legal
retention, or an audit export. They are also not analytics events and no product
metrics pipeline is attached.

There is intentionally no client-facing read, search, delete, or administration API, and no
automatic retention or pruning job; rows stay until a future controlled maintenance path removes
them. The 60-per-minute limit is per authenticated identity and is not a network-level DDoS
protection layer.

## Example

Use the frontend hook for small operational status events only:

```tsx
import { useFrontendLogger } from "@/lib/logging";

const log = useFrontendLogger();

log({
  level: "info",
  event: "settings.saved",
  metadata: { section: "preferences" },
});
```

Server code can use the helper without changing control flow:

```ts
import { logger } from "../logging/server";

logger.warn("provider.unavailable", {
  metadata: { provider: "example" },
});
```

## Verification

Run against the compose Postgres and Valkey:

```bash
cd packages/server && bun test src/logging
```

These tests cover envelope validation, the session-derived actor, the per-user limit and the
stored row.
