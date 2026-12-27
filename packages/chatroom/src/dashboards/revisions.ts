import { TRPCError } from "@trpc/server";
import type { DashboardAction, SealedDashboard } from "contracts/chatroom/dashboards";
import { and, eq } from "drizzle-orm";
import { CAPSULE_BYTES, toBase64Url } from "radium-crypto";

import { toBuffer } from "platform/db/bytes";
import {
  dashboardRevisions,
  type DashboardRevisionRow,
  type DashboardRow,
  dashboards,
} from "platform/db/schema/dashboards";
import type { Database } from "platform/ports/types";
import { invalidSealedContent } from "../chats/sealing";

/** A change was prepared from a revision that is no longer the latest; nothing was written. */
export class StaleRevisionError extends TRPCError {
  constructor() {
    super({
      code: "CONFLICT",
      message: "The dashboard changed in the meantime. Open its latest version and try again.",
    });
  }
}

/** Both boxes sealed to `epoch`, each larger than a bare capsule. */
function requireBoxes(content: SealedDashboard, epoch: number): void {
  if (
    content.epoch !== epoch ||
    content.title.byteLength <= CAPSULE_BYTES ||
    content.program.byteLength <= CAPSULE_BYTES
  ) {
    invalidSealedContent();
  }
}

/** Writes the first revision of a dashboard inserted with `latest_revision` 1. */
export async function insertFirstRevision(
  tx: Database,
  dashboard: DashboardRow,
  content: SealedDashboard,
  chatId: string,
): Promise<void> {
  requireBoxes(content, dashboard.keyEpoch);
  await tx.insert(dashboardRevisions).values({
    dashboardId: dashboard.id,
    revision: 1,
    keyEpoch: content.epoch,
    sealedTitle: toBuffer(content.title),
    sealedProgram: toBuffer(content.program),
    action: "create",
    userId: dashboard.userId,
    chatId,
  });
}

/**
 * Saves `content` as the newest revision, with the history entry it is. `dashboard` must be locked
 * by this transaction, its key already checked with `currentDashboardKey`; `base` is the revision
 * the change was prepared from.
 */
export async function appendRevision(
  tx: Database,
  dashboard: DashboardRow,
  change: {
    base: number;
    content: SealedDashboard;
    action: Exclude<DashboardAction, "create">;
    userId: string;
    /** The source chat of a model's edit; page changes have none. */
    chatId: string | null;
  },
): Promise<number> {
  if (change.base !== dashboard.latestRevision) throw new StaleRevisionError();
  requireBoxes(change.content, dashboard.keyEpoch);
  const revision = dashboard.latestRevision + 1;
  await tx.insert(dashboardRevisions).values({
    dashboardId: dashboard.id,
    revision,
    keyEpoch: change.content.epoch,
    sealedTitle: toBuffer(change.content.title),
    sealedProgram: toBuffer(change.content.program),
    action: change.action,
    userId: change.userId,
    chatId: change.chatId,
  });
  await tx
    .update(dashboards)
    .set({ latestRevision: revision, updatedAt: new Date() })
    .where(eq(dashboards.id, dashboard.id));
  return revision;
}

/**
 * Replaces the latest revision's boxes with the same content sealed to a rotation's new epoch.
 * What the entry says happened stays as it was.
 */
export async function resealLatestRevision(
  tx: Database,
  dashboard: DashboardRow,
  rotation: { epoch: { epoch: number }; base: number; content: SealedDashboard },
): Promise<void> {
  if (rotation.base !== dashboard.latestRevision) throw new StaleRevisionError();
  requireBoxes(rotation.content, rotation.epoch.epoch);
  await tx
    .update(dashboardRevisions)
    .set({
      keyEpoch: rotation.content.epoch,
      sealedTitle: toBuffer(rotation.content.title),
      sealedProgram: toBuffer(rotation.content.program),
    })
    .where(
      and(
        eq(dashboardRevisions.dashboardId, dashboard.id),
        eq(dashboardRevisions.revision, dashboard.latestRevision),
      ),
    );
}

/** A revision's boxes as served to a reader. */
export function servedRevision(row: DashboardRevisionRow) {
  return {
    revision: row.revision,
    epoch: row.keyEpoch,
    title: toBase64Url(row.sealedTitle),
    program: toBase64Url(row.sealedProgram),
  };
}
