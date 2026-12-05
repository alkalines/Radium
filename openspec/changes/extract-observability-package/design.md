# Design

## Context

Capture today is hardwired to Drizzle ingest + job enqueue + export, though
its inputs (decompose/hash/assemble) are pure. The sink port is the seam
that also makes the package embeddable later.

## Decisions

- **Three layers kept distinct**: pure core (canonical/decompose/hash),
  capture-with-sink, server app (ingest/reads/retention/export jobs).
- **Sealing via injected sealer**: no owner key → fingerprints only, exactly
  as today; the capsule/AAD logic stays behind the port.
- **Notify remains synchronous best-effort** at producers (savepoint), with
  push delivery async via outbox as today.

## Risks

- The capture lie-to-sentences path has many exit branches; keep
  capture.test.ts + producer assertions (turn/acp/limits) as the gate.
