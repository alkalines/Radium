import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, smallint, text, timestamp } from "drizzle-orm/pg-core";
import type { LoggingMetadata } from "contracts/logging";

import { user } from "./auth";

/**
 * Operational log events ingested from clients (`logging.ingest`). Not audit evidence: no tamper
 * evidence, no export, no transcripts. Every bound is enforced before insert by
 * `isLoggingEnvelopeWithinLimits`.
 *
 * `actor_id` is `ON DELETE SET NULL`: events are diagnostics, so deleting an account unlinks them
 * from the person (privacy) without erasing the operational record. Rows are append-only. The
 * Convex component never pruned them; a retention task deleting `received_at` older than the
 * retention window can use `log_events_received_at_idx`.
 */
export const logEvents = pgTable(
  "log_events",
  {
    id: text("id").primaryKey(),
    /** Session user that submitted the event; never client-supplied. */
    actorId: text("actor_id").references(() => user.id, { onDelete: "set null" }),
    /** Envelope contract version. */
    version: smallint("version").notNull(),
    level: text("level").notNull(),
    event: text("event").notNull(),
    message: text("message"),
    source: text("source").notNull(),
    product: text("product").notNull(),
    /** Client/event time: context only, not trusted for ordering. */
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }).notNull(),
    /** Server clock at receipt. */
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    requestId: text("request_id"),
    traceId: text("trace_id"),
    correlationSessionId: text("correlation_session_id"),
    /** Flat primitive fields, bounded to a few KB by the contract. */
    metadata: jsonb("metadata").$type<LoggingMetadata>(),
  },
  (table) => [
    check("log_events_level_check", sql`${table.level} in ('debug', 'info', 'warn', 'error')`),
    index("log_events_actor_received_at_idx").on(table.actorId, table.receivedAt),
    index("log_events_received_at_idx").on(table.receivedAt),
  ],
);
