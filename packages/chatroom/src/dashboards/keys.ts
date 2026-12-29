import { TRPCError } from "@trpc/server";
import {
  dashboardAudienceSchema,
  dashboardKeysResultSchema,
  dashboardRotationSchema,
} from "contracts/chatroom/dashboards";
import {
  CHAT_KEY_EPOCH_WINDOW,
  type ChatKeyInput,
  chatWrapRowSchema,
  type WrapInput,
  wrapInputSchema,
} from "contracts/e2ee/chat-keys";
import { positiveIntSchema } from "contracts/e2ee/keys";
import { and, asc, desc, eq, gt, inArray, lt, ne, or, sql } from "drizzle-orm";
import { equalBytes, toBase64Url } from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import {
  dashboardChatPermissions,
  type DashboardRow,
  dashboards,
  e2eeDashboardKeys,
  type E2eeDashboardKeyRow,
  e2eeDashboardKeyWraps,
  type E2eeDashboardKeyWrapRow,
} from "platform/db/schema/dashboards";
import { e2eeWorkspaceEpochs } from "platform/db/schema/e2ee";
import { identitiesByKeyId } from "platform/e2ee/directory";
import { invalidKeys, lockWorkspace } from "platform/e2ee/policy";
import type { Database } from "platform/ports/types";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import type { ChatWorkspace } from "../chats/access";
import {
  dashboardStatements,
  epochIsBound,
  type KeyAudience,
  validateAudienceChange,
  validateEpoch,
  validateWraps,
  workspaceMemberKeyAvailable,
} from "../e2ee/epochs";
import {
  announceDashboardChange,
  authorizeDashboard,
  dashboardAudience,
  dashboardMemberIds,
  dashboardProcedure,
  lockDashboard,
  managedDashboardProcedure,
  setDashboardMembers,
} from "./access";
import { resealLatestRevision } from "./revisions";

/*
 * Dashboard key epochs and wraps, under the same rules as chat keys (`../e2ee/epochs.ts`). Unlike
 * chats, every epoch is signed and bound, and a rotation reseals the latest revision with it, so
 * a reader only ever needs the current key to open the page.
 */

async function currentAudience(db: Database, dashboard: DashboardRow): Promise<KeyAudience> {
  return {
    scope: dashboard.scope,
    creatorId: dashboard.userId,
    members: await dashboardMemberIds(db, dashboard.id),
  };
}

/**
 * Whether the current epoch must be replaced before anything new is sealed: a recipient lost
 * access, or (workspace dashboards) the workspace key rotated since, so a removed member's key
 * still opens it.
 */
async function keyStaleness(db: Database, dashboard: DashboardRow, workspace: ChatWorkspace) {
  if (dashboard.scope !== "workspace" || workspace.keyEpoch === null) {
    return { rekey: dashboard.rekey, staleForWorkspace: false };
  }
  const [row] = await db
    .select({
      older: sql<boolean>`${e2eeDashboardKeys.createdAt} < ${e2eeWorkspaceEpochs.createdAt}`,
    })
    .from(e2eeDashboardKeys)
    .innerJoin(
      e2eeWorkspaceEpochs,
      and(
        eq(e2eeWorkspaceEpochs.workspaceId, workspace.id),
        eq(e2eeWorkspaceEpochs.epoch, workspace.keyEpoch),
      ),
    )
    .where(
      and(
        eq(e2eeDashboardKeys.dashboardId, dashboard.id),
        eq(e2eeDashboardKeys.epoch, dashboard.keyEpoch),
      ),
    );
  return { rekey: dashboard.rekey, staleForWorkspace: row?.older ?? false };
}

/** The key a client says it sealed to (an edit from a turn). */
export type PinnedDashboardKey = { e2eeId: string; epoch: number; publicKey: Uint8Array };

/**
 * The current epoch for sealing NEW content, or `null` while it is stale, unbound, or (workspace
 * dashboards) nobody holds the workspace member key. With `pinned` it must be exactly that key.
 */
export async function currentDashboardKey(
  db: Database,
  dashboard: DashboardRow,
  workspace: ChatWorkspace,
  pinned?: PinnedDashboardKey,
): Promise<E2eeDashboardKeyRow | null> {
  const stale = await keyStaleness(db, dashboard, workspace);
  if (stale.rekey || stale.staleForWorkspace) return null;
  if (dashboard.scope === "workspace" && !(await workspaceMemberKeyAvailable(db, workspace))) {
    return null;
  }
  const [key] = await db
    .select()
    .from(e2eeDashboardKeys)
    .where(
      and(
        eq(e2eeDashboardKeys.dashboardId, dashboard.id),
        eq(e2eeDashboardKeys.epoch, dashboard.keyEpoch),
      ),
    );
  if (
    !key ||
    (pinned &&
      (pinned.e2eeId !== dashboard.e2eeId ||
        pinned.epoch !== key.epoch ||
        !equalBytes(pinned.publicKey, key.publicKey)))
  ) {
    return null;
  }
  const bound = await epochIsBound(
    db,
    dashboardStatements,
    dashboard,
    await currentAudience(db, dashboard),
    key,
    async (userId) => (await authorizeDashboard(db, dashboard.id, userId)) !== null,
  );
  return bound ? key : null;
}

async function insertEpoch(
  tx: Database,
  dashboardId: string,
  epoch: ChatKeyInput,
  userId: string,
): Promise<void> {
  if (!epoch.signerKeyId || !epoch.signature || !epoch.bindingSignature) invalidKeys();
  await tx.insert(e2eeDashboardKeys).values({
    id: newId(),
    dashboardId,
    epoch: epoch.epoch,
    keyId: epoch.keyId,
    suite: epoch.suite,
    publicKey: toBuffer(epoch.publicKey),
    signerUserId: userId,
    signerKeyId: epoch.signerKeyId,
    signature: toBuffer(epoch.signature),
    bindingSignature: toBuffer(epoch.bindingSignature),
    bindingMembers: epoch.bindingMembers ?? null,
  });
}

/** Stores validated wraps of a manager, replacing earlier ones to the same recipient key. */
async function insertWraps(
  tx: Database,
  dashboardId: string,
  workspaceId: string,
  wraps: WrapInput[],
): Promise<void> {
  if (wraps.length === 0) return;
  await tx
    .insert(e2eeDashboardKeyWraps)
    .values(
      wraps.map((wrap) => ({
        id: newId(),
        dashboardId,
        workspaceId,
        dashboardEpoch: wrap.chatEpoch,
        recipient: wrap.recipient,
        userId: wrap.recipient === "identity" ? wrap.userId : null,
        workspaceEpoch: wrap.recipient === "workspace" ? wrap.workspaceEpoch : null,
        recipientKeyId: wrap.recipientKeyId,
        sealed: toBuffer(wrap.sealed),
      })),
    )
    .onConflictDoUpdate({
      target: [
        e2eeDashboardKeyWraps.dashboardId,
        e2eeDashboardKeyWraps.dashboardEpoch,
        e2eeDashboardKeyWraps.recipientKeyId,
      ],
      set: {
        recipient: sql`excluded.recipient`,
        userId: sql`excluded.user_id`,
        workspaceEpoch: sql`excluded.workspace_epoch`,
        sealed: sql`excluded.sealed`,
      },
    });
}

/** Stores a new dashboard's first epoch, already bound to its id and audience, and its wraps. */
export async function insertDashboardKeys(
  tx: Database,
  dashboard: DashboardRow,
  workspace: ChatWorkspace,
  keys: { epoch: ChatKeyInput; wraps: WrapInput[] },
): Promise<void> {
  if (keys.epoch.epoch !== 1) invalidKeys();
  const audience = await currentAudience(tx, dashboard);
  await validateEpoch(tx, dashboardStatements, dashboard, keys.epoch, dashboard.userId, {
    audience,
    required: true,
  });
  await validateWraps(tx, audience, workspace, keys.wraps, [1]);
  await insertEpoch(tx, dashboard.id, keys.epoch, dashboard.userId);
  await insertWraps(tx, dashboard.id, workspace.id, keys.wraps);
}

function wrapOutput(row: E2eeDashboardKeyWrapRow) {
  return {
    id: row.id,
    chatEpoch: row.dashboardEpoch,
    recipient: row.recipient,
    userId: row.userId,
    workspaceEpoch: row.workspaceEpoch,
    recipientKeyId: row.recipientKeyId,
    sealed: toBase64Url(row.sealed),
  };
}

const STALE_WRAP_PAGE = 100;

export const dashboardKeyProcedures = {
  /**
   * Public epochs of a dashboard the caller can open (exactly `epoch` when given, else the newest
   * {@link CHAT_KEY_EPOCH_WINDOW}, ascending), only the wraps the caller can use, and who signed.
   */
  keys: dashboardProcedure
    .input(z.object({ epoch: positiveIntSchema.optional() }))
    .output(dashboardKeysResultSchema)
    .query(async ({ ctx, input }) => {
      const { db, dashboard, workspace } = ctx;
      const epochs = (
        await db
          .select()
          .from(e2eeDashboardKeys)
          .where(
            and(
              eq(e2eeDashboardKeys.dashboardId, dashboard.id),
              input.epoch === undefined ? undefined : eq(e2eeDashboardKeys.epoch, input.epoch),
            ),
          )
          .orderBy(desc(e2eeDashboardKeys.epoch))
          .limit(CHAT_KEY_EPOCH_WINDOW)
      ).reverse();
      const wraps =
        epochs.length === 0
          ? []
          : await db
              .select()
              .from(e2eeDashboardKeyWraps)
              .where(
                and(
                  eq(e2eeDashboardKeyWraps.dashboardId, dashboard.id),
                  inArray(
                    e2eeDashboardKeyWraps.dashboardEpoch,
                    epochs.map((row) => row.epoch),
                  ),
                  or(
                    eq(e2eeDashboardKeyWraps.recipient, "workspace"),
                    eq(e2eeDashboardKeyWraps.userId, ctx.identity.id),
                  ),
                ),
              )
              .orderBy(asc(e2eeDashboardKeyWraps.dashboardEpoch));
      // A signer may have left the workspace; being able to open the dashboard is what allows
      // resolving exactly that key.
      const signers = await Promise.all(
        [...new Set(epochs.map((row) => row.signerKeyId))].map((keyId) =>
          identitiesByKeyId(db, ctx.identity.id, [keyId], keyId),
        ),
      );
      return {
        dashboard: dashboard.id,
        workspace: workspace.id,
        e2eeId: dashboard.e2eeId,
        keyEpoch: dashboard.keyEpoch,
        scope: dashboard.scope,
        creatorId: dashboard.userId,
        ...(await keyStaleness(db, dashboard, workspace)),
        members: await dashboardMemberIds(db, dashboard.id),
        epochs: epochs.map((row) => ({
          epoch: row.epoch,
          keyId: row.keyId,
          suite: row.suite,
          publicKey: toBase64Url(row.publicKey),
          signerUserId: row.signerUserId,
          signerKeyId: row.signerKeyId,
          signature: toBase64Url(row.signature),
          bindingSignature: toBase64Url(row.bindingSignature),
          bindingMembers: row.bindingMembers,
          createdAt: row.createdAt.getTime(),
        })),
        wraps: wraps.map(wrapOutput),
        signers: signers.flat().filter((signer) => signer !== null),
      };
    }),

  /**
   * Starts the next epoch for the unchanged audience and reseals the latest revision to it. The
   * creator may always; the workspace owner only replaces an epoch that no longer takes content.
   */
  rotate: managedDashboardProcedure
    .input(dashboardRotationSchema)
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const dashboard = await lockDashboard(tx, ctx.dashboard.id);
        if (input.epoch.epoch !== dashboard.keyEpoch + 1) invalidKeys();
        if (
          dashboard.userId !== ctx.identity.id &&
          (await currentDashboardKey(tx, dashboard, workspace))
        ) {
          invalidKeys();
        }
        const audience = await currentAudience(tx, dashboard);
        await validateEpoch(tx, dashboardStatements, dashboard, input.epoch, ctx.identity.id, {
          audience,
          required: true,
        });
        await validateWraps(tx, audience, workspace, input.wraps, [input.epoch.epoch]);
        await insertEpoch(tx, dashboard.id, input.epoch, ctx.identity.id);
        await insertWraps(tx, dashboard.id, workspace.id, input.wraps);
        await tx
          .update(dashboards)
          .set({ keyEpoch: input.epoch.epoch, rekey: false })
          .where(eq(dashboards.id, dashboard.id));
        await resealLatestRevision(tx, dashboard, input);
      });
      await announceDashboardChange(
        ctx.kv,
        await dashboardAudience(ctx.db, ctx.dashboard, ctx.workspace),
        ctx.dashboard,
      );
    }),

  /**
   * Changes who can open the dashboard. Creator only. Always starts an epoch bound to the next
   * audience; widening also wraps earlier epochs for the added readers, and leaving `workspace`
   * deletes every wrap the whole workspace could open.
   */
  setAudience: dashboardProcedure
    .input(dashboardAudienceSchema)
    .mutation(async ({ ctx, input }) => {
      if (ctx.dashboard.userId !== ctx.identity.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only the dashboard's creator can change who sees it.",
        });
      }
      if (input.scope !== "shared" && input.members !== undefined) invalidKeys();
      const before = await dashboardAudience(ctx.db, ctx.dashboard, ctx.workspace);
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const dashboard = await lockDashboard(tx, ctx.dashboard.id);
        const members = input.members ?? [];
        const previous = await currentAudience(tx, dashboard);
        await setDashboardMembers(tx, dashboard, workspace, members);
        const { epoch, wraps } = input.keys;
        await validateAudienceChange(
          tx,
          dashboardStatements,
          dashboard,
          workspace,
          ctx.identity.id,
          {
            keyEpoch: dashboard.keyEpoch,
            previous,
            next: { scope: input.scope, creatorId: dashboard.userId, members },
            keys: { rotate: epoch, wraps },
          },
        );
        await insertEpoch(tx, dashboard.id, epoch, ctx.identity.id);
        await insertWraps(tx, dashboard.id, workspace.id, wraps);
        if (dashboard.scope === "workspace" && input.scope !== "workspace") {
          await tx
            .delete(e2eeDashboardKeyWraps)
            .where(
              and(
                eq(e2eeDashboardKeyWraps.dashboardId, dashboard.id),
                eq(e2eeDashboardKeyWraps.recipient, "workspace"),
              ),
            );
          // The owner stops managing it; their answers must not revive if it is widened again.
          await tx
            .delete(dashboardChatPermissions)
            .where(
              and(
                eq(dashboardChatPermissions.dashboardId, dashboard.id),
                ne(dashboardChatPermissions.userId, dashboard.userId),
              ),
            );
        }
        await tx
          .update(dashboards)
          .set({ scope: input.scope, keyEpoch: epoch.epoch, rekey: false })
          .where(eq(dashboards.id, dashboard.id));
        await resealLatestRevision(tx, dashboard, input.keys);
      });
      const after = await dashboardAudience(
        ctx.db,
        { ...ctx.dashboard, scope: input.scope },
        ctx.workspace,
      );
      await announceDashboardChange(ctx.kv, [...before, ...after], ctx.dashboard);
    }),

  /**
   * Pages workspace wraps sealed to an epoch older than the workspace's current one, for the
   * owner's background rewrap after a rotation. Keyset on wrap id.
   */
  staleWraps: ownedWorkspaceProcedure
    .input(z.object({ cursor: z.string().max(64).nullable() }))
    .output(
      z.object({
        page: z.array(chatWrapRowSchema.extend({ dashboard: z.string() })),
        continueCursor: z.string().nullable(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(e2eeDashboardKeyWraps)
        .where(
          and(
            eq(e2eeDashboardKeyWraps.workspaceId, ctx.workspace.id),
            eq(e2eeDashboardKeyWraps.recipient, "workspace"),
            lt(e2eeDashboardKeyWraps.workspaceEpoch, ctx.workspace.keyEpoch ?? 0),
            input.cursor === null ? undefined : gt(e2eeDashboardKeyWraps.id, input.cursor),
          ),
        )
        .orderBy(asc(e2eeDashboardKeyWraps.id))
        .limit(STALE_WRAP_PAGE + 1);
      const page = rows.slice(0, STALE_WRAP_PAGE);
      return {
        page: page.map((row) => ({ ...wrapOutput(row), dashboard: row.dashboardId })),
        continueCursor: rows.length > STALE_WRAP_PAGE ? (page.at(-1)?.id ?? null) : null,
      };
    }),

  /** Replaces stale workspace wraps with wraps to the current workspace epoch (same epoch). */
  replaceWraps: ownedWorkspaceProcedure
    .input(
      z.object({
        replacements: z
          .array(z.object({ oldWrap: z.string().min(1).max(64), wrap: wrapInputSchema }))
          .max(STALE_WRAP_PAGE),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        for (const { oldWrap, wrap } of input.replacements) {
          const [old] = await tx
            .select({ wrap: e2eeDashboardKeyWraps, dashboard: dashboards })
            .from(e2eeDashboardKeyWraps)
            .innerJoin(dashboards, eq(dashboards.id, e2eeDashboardKeyWraps.dashboardId))
            .where(eq(e2eeDashboardKeyWraps.id, oldWrap));
          if (
            !old ||
            old.wrap.workspaceId !== workspace.id ||
            old.wrap.recipient !== "workspace" ||
            old.wrap.workspaceEpoch === null ||
            old.wrap.workspaceEpoch >= (workspace.keyEpoch ?? 0) ||
            wrap.recipient !== "workspace" ||
            wrap.chatEpoch !== old.wrap.dashboardEpoch
          ) {
            invalidKeys();
          }
          const { dashboard } = old;
          const audience = { scope: dashboard.scope, creatorId: dashboard.userId, members: [] };
          await validateWraps(tx, audience, workspace, [wrap], [wrap.chatEpoch]);
          await insertWraps(tx, dashboard.id, workspace.id, [wrap]);
          await tx.delete(e2eeDashboardKeyWraps).where(eq(e2eeDashboardKeyWraps.id, oldWrap));
        }
      });
    }),
};
