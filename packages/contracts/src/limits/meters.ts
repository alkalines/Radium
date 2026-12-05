import { z } from "zod";

/**
 * Usage-limit meters: every upstream signal (response headers, usage polls, error bodies) and the
 * owner's metered budget normalizes to this shape. Fraction used is derived, never stored. Stored
 * as `jsonb` on `credential_limits` and `limit_events`.
 */

export const meterUnitSchema = z.enum([
  "percent",
  "usd",
  "requests",
  /** Upstream credit balance that is not USD (ChatGPT Codex credits). */
  "credits",
]);

export type MeterUnit = z.infer<typeof meterUnitSchema>;

export const meterSourceSchema = z.enum(["header", "poll", "error", "metered"]);

export type MeterSource = z.infer<typeof meterSourceSchema>;

export const meterSchema = z.object({
  /** Stable per adapter, e.g. `codex:primary`, `openrouter:key`, `budget`. */
  id: z.string(),
  label: z.string(),
  /** `account` meters are shared by every key of the upstream account. */
  scope: z.enum(["credential", "account"]),
  unit: meterUnitSchema,
  /** Percent meters: 0–100; other units: amount used. */
  used: z.number().optional(),
  /** Absent for percent meters and uncapped balances. */
  limit: z.number().optional(),
  /** Balances without a cap. */
  remaining: z.number().optional(),
  /** Window length; absent means the meter never resets. */
  windowSeconds: z.number().optional(),
  /** Epoch ms. */
  resetsAt: z.number().optional(),
  source: meterSourceSchema,
  /** Epoch ms. */
  observedAt: z.number(),
});

export type Meter = z.infer<typeof meterSchema>;

/** Meters and plan learned from one response, error body, or poll. */
export const limitObservationSchema = z.object({
  meters: z.array(meterSchema),
  plan: z.string().optional(),
});

export type LimitObservation = z.infer<typeof limitObservationSchema>;

export const budgetPeriodSchema = z.enum(["day", "week", "month"]);

export type BudgetPeriod = z.infer<typeof budgetPeriodSchema>;

/** Owner budget metered from Radium's own completions on one credential. */
export const credentialBudgetSchema = z.object({
  /** USD, > 0. */
  amount: z.number().positive("Budget amount must be greater than 0 USD.").finite(),
  period: budgetPeriodSchema,
});

export type CredentialBudget = z.infer<typeof credentialBudgetSchema>;

export const alertLevelSchema = z.enum(["low", "critical", "exhausted"]);

export type AlertLevel = z.infer<typeof alertLevelSchema>;

/** Highest alert already fired for a meter; cleared (re-armed) by a reset or hysteresis. */
export const alertStateSchema = z.object({
  meter: z.string(),
  level: alertLevelSchema,
  resetsAt: z.number().optional(),
});

export type AlertState = z.infer<typeof alertStateSchema>;

export const limitEventKindSchema = z.enum([
  "limit_low",
  "limit_critical",
  "limit_exhausted",
  "limit_reset",
  "credential_expired",
  "credential_restored",
  "poll_failed",
]);

export type LimitEventKind = z.infer<typeof limitEventKindSchema>;
