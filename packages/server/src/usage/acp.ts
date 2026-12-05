import {
  type AcpProfile,
  type AcpStopReason,
  acpStopReasonSchema,
  type AcpTurnReport,
  acpTurnReportSchema,
  type AcpTurnUsage,
  acpTurnUsageSchema,
} from "contracts/acp/contract";
import { and, eq } from "drizzle-orm";

import { newId } from "platform/db/id";
import { acpCommands } from "platform/db/schema/acp";
import { acpUsage } from "platform/db/schema/usage";
import { enqueue, type Transaction } from "platform/jobs/enqueue";
import { PRICE_USAGE_JOB } from "./pricing";

/** The finished turn as the bound Worker's turn-end patch reports it. */
export type AcpTurnRecord = {
  session: {
    chatId: string;
    workspaceId: string;
    workerId: string;
    agentId: string;
    profile: AcpProfile;
  };
  report: AcpTurnReport;
  tokens: AcpTurnUsage | undefined;
  stopReason: AcpStopReason | undefined;
};

/**
 * Record one finished turn from the bound Worker's turn-end patch, inside the caller's
 * transaction, and enqueue its pricing (`usage:price`) so pricing reads never slow or fail the
 * lifecycle write. Idempotent per prompt command: the Worker retries patches whose receipt it
 * lost. Ignored without error: `gateway` profile sessions (their Gateway completions are the
 * record), a report that does not parse, and a command that is not a `prompt` of this chat.
 * Malformed token counts or stop reasons are dropped from an otherwise valid turn.
 *
 * @returns `true` when pricing was enqueued: run `wakeJobRunners` after the transaction commits.
 */
export async function recordAcpTurn(tx: Transaction, input: AcpTurnRecord): Promise<boolean> {
  const { session } = input;
  // Gateway completions are the usage record, even for agents that send no session id.
  if (session.profile === "gateway") return false;
  const parsed = acpTurnReportSchema.safeParse(input.report);
  if (!parsed.success) return false;
  const report = parsed.data;

  const [command] = await tx
    .select({ userId: acpCommands.byUserId })
    .from(acpCommands)
    .where(
      and(
        eq(acpCommands.id, report.command),
        eq(acpCommands.chatId, session.chatId),
        eq(acpCommands.kind, "prompt"),
      ),
    )
    .limit(1);
  if (!command) return false;

  const now = Date.now();
  const tokens = acpTurnUsageSchema.safeParse(input.tokens);
  const stopReason = acpStopReasonSchema.safeParse(input.stopReason);
  const [turn] = await tx
    .insert(acpUsage)
    .values({
      id: newId(),
      workspaceId: session.workspaceId,
      chatId: session.chatId,
      workerId: session.workerId,
      agentId: session.agentId,
      commandId: report.command,
      userId: command.userId,
      startedAt: new Date(Math.min(report.startedAt, now)),
      endedAt: new Date(now),
      stopReason: stopReason.success ? stopReason.data : null,
      model: report.model ?? null,
      tokens: tokens.success ? tokens.data : null,
      agentCost:
        report.cost && report.cost.amount >= 0
          ? { amount: report.cost.amount, currency: report.cost.currency.slice(0, 8) }
          : null,
      pricing: { status: "pending" },
      pricingStatus: "pending",
    })
    .onConflictDoNothing({ target: [acpUsage.chatId, acpUsage.commandId] })
    .returning({ id: acpUsage.id });
  if (!turn) return false;

  await enqueue(tx, { type: PRICE_USAGE_JOB, payload: { turns: [turn.id] } });
  return true;
}
