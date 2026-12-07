import {
  ARCHIVED_EPOCH_PAGE,
  grantInputSchema,
  type GrantInput,
  MAX_GRANTS_PER_CALL,
  positiveIntSchema,
  rosterInputSchema,
  type RosterInput,
  workspaceArchivedEpochsSchema,
  type WorkspaceKeysInput,
  workspaceKeysInputSchema,
  workspaceKeyStateSchema,
} from "contracts/e2ee/keys";
import { and, asc, desc, eq, gt, gte, inArray, lte, max, sql } from "drizzle-orm";
import {
  grantStatement,
  ROSTER_EPOCH_WINDOW,
  rosterStatement,
  toBase64Url,
  verify,
} from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "../db/bytes";
import { newId } from "../db/id";
import {
  e2eeInvites,
  e2eeJoinRequests,
  e2eePhrases,
  e2eeRosters,
  type E2eeRosterRow,
  e2eeWorkspaceEpochs,
  type E2eeWorkspaceEpochRow,
  e2eeWorkspaceGrants,
  type E2eeWorkspaceGrantRow,
} from "../db/schema/e2ee";
import { workspaces } from "../db/schema/workspaces";
import { invalidate, type InvalidationKey } from "../live/invalidations";
import type { Kv } from "../ports/kv";
import type { Database } from "../ports/types";
import type { SecretStore } from "../secrets/store";
import { releaseNameCustody } from "./custody";
import { workspaceAudience } from "../workspaces/access";
import { ownedWorkspaceProcedure, workspaceProcedure } from "../workspaces/procedures";
import type { AdmitRosterWorkers, NotifyWorkspaceWorkers } from "../trpc/context";
import {
  activeIdentities,
  activeIdentity,
  invalidKeys,
  type LockedWorkspace,
  lockWorkspace,
  workspaceUsers,
} from "./policy";

/*
 * Workspace key epochs, grants and rosters (docs/deprecated/E2EE/Keys.md "Workspaces"). The server stores
 * public keys, sealed seeds and signed rosters and enforces who may write what; trust decisions
 * (roster verification, pins) happen in clients. Every write locks the workspace row first
 * (`lockWorkspace`), so key changes of one workspace are serialized.
 */

/** Newest owner-signed roster, or `null` before keys exist. */
export async function latestRoster(db: Database, workspaceId: string) {
  const [roster] = await db
    .select()
    .from(e2eeRosters)
    .where(eq(e2eeRosters.workspaceId, workspaceId))
    .orderBy(desc(e2eeRosters.version))
    .limit(1);
  return roster ?? null;
}

const rosterEntrySchema = z.object({ userId: z.string(), keyId: z.string() });

/** The part of a stored roster body re-grant checks read. */
const rosterMembersSchema = z.object({ members: z.array(rosterEntrySchema).max(200) });

/**
 * What the server checks of a roster body before storing it; clients verify the rest
 * (`verifyRoster`). Version 1 bodies predate Worker keys and carry no `workers`.
 */
const rosterBodySchema = rosterMembersSchema.extend({
  v: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  workspace: z.string(),
  version: z.number(),
  epoch: z.number(),
  owner: rosterEntrySchema,
  epochs: z.array(z.unknown()).max(200),
  workers: z.array(z.unknown()).optional(),
  archive: z.object({ through: z.number().int().min(0), hash: z.string().length(43) }).optional(),
});

function parseRosterBody<T extends z.ZodType>(schema: T, body: Uint8Array): z.output<T> {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return invalidKeys();
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : invalidKeys();
}

/** userId → keyId the newest roster lists, for checking member re-grants. */
export function rosterMembers(roster: Pick<E2eeRosterRow, "body"> | null): Map<string, string> {
  if (!roster) return new Map();
  const { members } = parseRosterBody(rosterMembersSchema, roster.body);
  return new Map(members.map((member) => [member.userId, member.keyId]));
}

/**
 * Verifies and stores a strictly newer roster signed by the owner's active identity, bound to this
 * workspace, its current `epoch` and owner, listing only current members with their active key
 * ids, and only active Workers with their current key set (checked through the host-injected
 * `admitRosterWorkers` port, owned by the workers domain). Version 3 bodies list at most
 * `ROSTER_EPOCH_WINDOW` epochs and commit to older ones through `archive`, whose hash is copied
 * onto the epoch row `archive.through` for readers. A roster listing Workers with no admission
 * port wired fails closed; one listing none needs no port.
 */
export async function storeRoster(
  tx: Database,
  workspace: LockedWorkspace,
  roster: RosterInput,
  epoch = workspace.keyEpoch,
  admitRosterWorkers?: AdmitRosterWorkers,
): Promise<void> {
  const owner = await activeIdentity(tx, workspace.ownerId);
  const previous = await latestRoster(tx, workspace.id);
  if (
    !owner ||
    epoch === null ||
    owner.keyId !== roster.signerKeyId ||
    roster.version <= (previous?.version ?? 0) ||
    !(await verify(
      owner.signingPublicKey,
      rosterStatement({ workspaceId: workspace.id, body: roster.body }),
      roster.signature,
    ))
  ) {
    invalidKeys();
  }

  const body = parseRosterBody(rosterBodySchema, roster.body);
  if (
    body.workspace !== workspace.id ||
    body.version !== roster.version ||
    body.epoch !== epoch ||
    body.owner.userId !== workspace.ownerId ||
    body.owner.keyId !== owner.keyId ||
    (body.v === 3 && body.epochs.length > ROSTER_EPOCH_WINDOW) ||
    (body.v !== 1 && body.workers === undefined) ||
    // Readers verify the archive chain; the server only bounds what it copies onto an epoch row.
    (body.v === 3 && (!body.archive || body.archive.through >= epoch))
  ) {
    invalidKeys();
  }
  const archive = body.v === 3 ? body.archive : undefined;

  const users = await workspaceUsers(tx, workspace);
  const identities = await activeIdentities(
    tx,
    body.members.map((member) => member.userId),
  );
  const seen = new Set<string>();
  for (const { userId, keyId } of body.members) {
    if (
      userId === workspace.ownerId ||
      !users.has(userId) ||
      seen.has(userId) ||
      identities.get(userId)?.keyId !== keyId
    ) {
      invalidKeys();
    }
    seen.add(userId);
  }
  const rosterWorkers = body.workers ?? [];
  if (rosterWorkers.length > 0 && !admitRosterWorkers) invalidKeys();
  await admitRosterWorkers?.(tx, workspace.id, rosterWorkers);

  await tx.insert(e2eeRosters).values({
    id: newId(),
    workspaceId: workspace.id,
    version: roster.version,
    body: toBuffer(roster.body),
    signature: toBuffer(roster.signature),
    signerKeyId: roster.signerKeyId,
  });
  if (archive && archive.through > 0) {
    await tx
      .update(e2eeWorkspaceEpochs)
      .set({ rosterArchiveHash: archive.hash })
      .where(
        and(
          eq(e2eeWorkspaceEpochs.workspaceId, workspace.id),
          eq(e2eeWorkspaceEpochs.epoch, archive.through),
        ),
      );
  }
}

/**
 * Validates and stores signed grants from `granterUserId`. A grant must target the active identity
 * of a current workspace user, be signed by the granter's active identity over the exact sealed
 * box, and name an existing epoch; an owner grant must go to the owner. Members other than the
 * owner may only re-grant the member key of an epoch they hold, to the identity the newest roster
 * lists (`allowSelf` admits the self-grant of an invite or phrase join instead).
 *
 * An existing grant for the same recipient, epoch and purpose is replaced when it was for another
 * identity or the owner replaces a non-owner grant, so junk can never block the owner's grant and
 * retries keep endorsed ciphertext. An owner-signed member grant of the current epoch resolves the
 * recipient's key request for that identity.
 */
export async function storeGrants(
  tx: Database,
  workspace: LockedWorkspace,
  grants: GrantInput[],
  granterUserId: string,
  options: { allowSelf?: boolean } = {},
): Promise<void> {
  if (grants.length === 0) return;
  const users = await workspaceUsers(tx, workspace);
  const identities = await activeIdentities(tx, [
    granterUserId,
    ...grants.map((grant) => grant.userId),
  ]);
  const granter = identities.get(granterUserId);
  const byOwner = granterUserId === workspace.ownerId;
  const epochNumbers = [...new Set(grants.map((grant) => grant.epoch))];
  const epochs = new Set(
    (
      await tx
        .select({ epoch: e2eeWorkspaceEpochs.epoch })
        .from(e2eeWorkspaceEpochs)
        .where(
          and(
            eq(e2eeWorkspaceEpochs.workspaceId, workspace.id),
            inArray(e2eeWorkspaceEpochs.epoch, epochNumbers),
          ),
        )
    ).map((row) => row.epoch),
  );

  // A member re-grant needs the newest roster and the granter's own member grants.
  let listed: Map<string, string> | null = null;
  let held: Set<number> | null = null;
  if (!byOwner && !options.allowSelf) {
    listed = rosterMembers(await latestRoster(tx, workspace.id));
    held = new Set(
      (
        await tx
          .select({ epoch: e2eeWorkspaceGrants.epoch })
          .from(e2eeWorkspaceGrants)
          .where(
            and(
              eq(e2eeWorkspaceGrants.workspaceId, workspace.id),
              eq(e2eeWorkspaceGrants.userId, granterUserId),
              eq(e2eeWorkspaceGrants.purpose, "member"),
              eq(e2eeWorkspaceGrants.recipientKeyId, granter?.keyId ?? ""),
              inArray(e2eeWorkspaceGrants.epoch, epochNumbers),
            ),
          )
      ).map((row) => row.epoch),
    );
  }

  const resolved: { userId: string; keyId: string }[] = [];
  for (const grant of grants) {
    const recipient = identities.get(grant.userId);
    if (
      !users.has(grant.userId) ||
      !recipient ||
      recipient.keyId !== grant.recipientKeyId ||
      !granter ||
      granter.keyId !== grant.granterKeyId ||
      (grant.purpose === "owner" && grant.userId !== workspace.ownerId) ||
      (!options.allowSelf && !byOwner && granterUserId === grant.userId) ||
      !epochs.has(grant.epoch) ||
      !(await verify(
        granter.signingPublicKey,
        grantStatement({
          workspaceId: workspace.id,
          epoch: grant.epoch,
          purpose: grant.purpose,
          recipientUserId: grant.userId,
          recipientKeyId: grant.recipientKeyId,
          sealed: grant.sealed,
        }),
        grant.signature,
      ))
    ) {
      invalidKeys();
    }
    if (
      listed &&
      held &&
      (grant.purpose !== "member" ||
        listed.get(grant.userId) !== grant.recipientKeyId ||
        !held.has(grant.epoch))
    ) {
      invalidKeys();
    }

    const existing = e2eeWorkspaceGrants;
    await tx
      .insert(e2eeWorkspaceGrants)
      .values({
        id: newId(),
        workspaceId: workspace.id,
        epoch: grant.epoch,
        purpose: grant.purpose,
        userId: grant.userId,
        recipientKeyId: grant.recipientKeyId,
        granterUserId,
        granterKeyId: grant.granterKeyId,
        sealed: toBuffer(grant.sealed),
        signature: toBuffer(grant.signature),
      })
      .onConflictDoUpdate({
        target: [existing.workspaceId, existing.userId, existing.epoch, existing.purpose],
        set: {
          recipientKeyId: sql`excluded.recipient_key_id`,
          granterUserId: sql`excluded.granter_user_id`,
          granterKeyId: sql`excluded.granter_key_id`,
          sealed: sql`excluded.sealed`,
          signature: sql`excluded.signature`,
          createdAt: sql`excluded.created_at`,
        },
        setWhere: sql`${existing.recipientKeyId} <> excluded.recipient_key_id or (${existing.granterUserId} <> ${workspace.ownerId} and excluded.granter_user_id = ${workspace.ownerId})`,
      });

    if (
      grant.purpose === "member" &&
      grant.epoch === workspace.keyEpoch &&
      byOwner &&
      grant.userId !== granterUserId
    ) {
      resolved.push({ userId: grant.userId, keyId: grant.recipientKeyId });
    }
  }

  // Only an owner-signed grant resolves a key request; a member's re-grant may be junk.
  for (const { userId, keyId } of resolved) {
    await tx
      .delete(e2eeJoinRequests)
      .where(
        and(
          eq(e2eeJoinRequests.workspaceId, workspace.id),
          eq(e2eeJoinRequests.userId, userId),
          eq(e2eeJoinRequests.keyId, keyId),
        ),
      );
  }
}

/**
 * Inserts the next epoch with the owner's coverage and the roster listing it, and moves the
 * workspace to it, in the caller's transaction (the workspace row is locked). The first epoch
 * comes with roster version 1; both keys need the owner's grants of this epoch.
 */
export async function insertWorkspaceEpoch(
  tx: Database,
  workspace: LockedWorkspace,
  input: WorkspaceKeysInput,
  admitRosterWorkers?: AdmitRosterWorkers,
  secrets?: SecretStore,
): Promise<void> {
  const { epoch, grants, roster } = input;
  if (
    (workspace.keyEpoch === null && roster.version !== 1) ||
    epoch.epoch !== (workspace.keyEpoch ?? 0) + 1 ||
    epoch.memberKeyId === epoch.ownerKeyId ||
    grants.some((grant) => grant.epoch !== epoch.epoch) ||
    !(["member", "owner"] as const).every((purpose) =>
      grants.some((grant) => grant.userId === workspace.ownerId && grant.purpose === purpose),
    )
  ) {
    invalidKeys();
  }

  await tx.insert(e2eeWorkspaceEpochs).values({
    id: newId(),
    workspaceId: workspace.id,
    epoch: epoch.epoch,
    suite: epoch.suite,
    memberKeyId: epoch.memberKeyId,
    memberPublicKey: toBuffer(epoch.memberPublicKey),
    ownerKeyId: epoch.ownerKeyId,
    ownerPublicKey: toBuffer(epoch.ownerPublicKey),
    createdBy: workspace.ownerId,
  });
  const updated = { ...workspace, keyEpoch: epoch.epoch };
  await storeGrants(tx, updated, grants, workspace.ownerId);
  await storeRoster(tx, updated, roster, epoch.epoch, admitRosterWorkers);
  await tx.update(workspaces).set({ keyEpoch: epoch.epoch }).where(eq(workspaces.id, workspace.id));
  // Custody-sealed legacy names reseal to the new member key; failure keeps the sidecars.
  if (secrets) {
    await releaseNameCustody(secrets, tx, workspace.id, {
      epoch: epoch.epoch,
      memberKeyId: epoch.memberKeyId,
      memberPublicKey: epoch.memberPublicKey,
    });
  }
}

/** Deletes every admission proof (invites, join requests) before the key epoch changes. */
export async function clearWorkspaceJoins(tx: Database, workspaceId: string): Promise<void> {
  await tx.delete(e2eeInvites).where(eq(e2eeInvites.workspaceId, workspaceId));
  await tx.delete(e2eeJoinRequests).where(eq(e2eeJoinRequests.workspaceId, workspaceId));
}

function epochOutput(row: E2eeWorkspaceEpochRow) {
  return {
    epoch: row.epoch,
    suite: row.suite,
    memberKeyId: row.memberKeyId,
    memberPublicKey: toBase64Url(row.memberPublicKey),
    ownerKeyId: row.ownerKeyId,
    ownerPublicKey: toBase64Url(row.ownerPublicKey),
    createdBy: row.createdBy,
    createdAt: row.createdAt.getTime(),
    rosterArchiveHash: row.rosterArchiveHash,
  };
}

function grantOutput(row: E2eeWorkspaceGrantRow) {
  return {
    epoch: row.epoch,
    purpose: row.purpose,
    userId: row.userId,
    recipientKeyId: row.recipientKeyId,
    granterUserId: row.granterUserId,
    granterKeyId: row.granterKeyId,
    sealed: toBase64Url(row.sealed),
    signature: toBase64Url(row.signature),
    createdAt: row.createdAt.getTime(),
  };
}

/** Query key of one workspace's key state, for invalidations. */
export function keyStateKey(workspace: string) {
  return { path: ["e2ee", "workspaceKeyState"], input: { workspace } };
}

/**
 * Tells everyone in the workspace that its key state changed; with `epochChanged` also their
 * workspace lists (which carry `keyEpoch`). The workspace's Workers re-read their trust state (the
 * roster and current epoch) through the host-injected `notifyWorkspaceWorkers` port when one is
 * wired. Call after commit.
 */
export async function announceKeyChange(
  db: Database,
  kv: Kv,
  workspace: { id: string; ownerId: string },
  epochChanged = false,
  notifyWorkspaceWorkers?: NotifyWorkspaceWorkers,
): Promise<void> {
  const keys: InvalidationKey[] = [keyStateKey(workspace.id)];
  if (epochChanged) keys.push({ path: ["workspaces", "list"] });
  await Promise.all([
    invalidate(kv, await workspaceAudience(db, workspace), keys),
    notifyWorkspaceWorkers?.(db, kv, workspace.id),
  ]);
}

export const workspaceKeyProcedures = {
  /**
   * Key state of a workspace for its owner and members: the roster window of epochs, the newest
   * roster, the caller's own grants of those epochs, each user's active key id and newest
   * owner-endorsed member grant, join proofs (owner) or key requests of listed members (members,
   * for re-grants), the current phrase wrapper and open invites (owner).
   */
  workspaceKeyState: workspaceProcedure.output(workspaceKeyStateSchema).query(async ({ ctx }) => {
    const workspace = ctx.workspace;
    const me = ctx.identity.id;
    const owner = workspace.role === "owner";

    const newestFirst = await ctx.db
      .select()
      .from(e2eeWorkspaceEpochs)
      .where(eq(e2eeWorkspaceEpochs.workspaceId, workspace.id))
      .orderBy(desc(e2eeWorkspaceEpochs.epoch))
      .limit(ROSTER_EPOCH_WINDOW);
    const epochs = newestFirst.reverse();
    const windowStart = epochs[0]?.epoch ?? 1;

    const [roster, users, myGrants, endorsed, requests, invites, phrase] = await Promise.all([
      latestRoster(ctx.db, workspace.id),
      workspaceUsers(ctx.db, workspace),
      ctx.db
        .select()
        .from(e2eeWorkspaceGrants)
        .where(
          and(
            eq(e2eeWorkspaceGrants.workspaceId, workspace.id),
            eq(e2eeWorkspaceGrants.userId, me),
            gte(e2eeWorkspaceGrants.epoch, windowStart),
          ),
        )
        .orderBy(asc(e2eeWorkspaceGrants.epoch)),
      // Only owner-endorsed member grants count: a member's re-grant may be junk.
      ctx.db
        .select({
          userId: e2eeWorkspaceGrants.userId,
          keyId: e2eeWorkspaceGrants.recipientKeyId,
          epoch: max(e2eeWorkspaceGrants.epoch),
        })
        .from(e2eeWorkspaceGrants)
        .where(
          and(
            eq(e2eeWorkspaceGrants.workspaceId, workspace.id),
            eq(e2eeWorkspaceGrants.purpose, "member"),
            eq(e2eeWorkspaceGrants.granterUserId, workspace.ownerId),
            gte(e2eeWorkspaceGrants.epoch, windowStart),
          ),
        )
        .groupBy(e2eeWorkspaceGrants.userId, e2eeWorkspaceGrants.recipientKeyId),
      ctx.db
        .select()
        .from(e2eeJoinRequests)
        .where(eq(e2eeJoinRequests.workspaceId, workspace.id))
        .orderBy(asc(e2eeJoinRequests.createdAt))
        .limit(400),
      owner
        ? ctx.db
            .select({
              inviteId: e2eeInvites.inviteId,
              invitedUserId: e2eeInvites.invitedUserId,
              expiresAt: e2eeInvites.expiresAt,
            })
            .from(e2eeInvites)
            .where(
              and(eq(e2eeInvites.workspaceId, workspace.id), gt(e2eeInvites.expiresAt, sql`now()`)),
            )
        : Promise.resolve([]),
      workspace.keyEpoch === null
        ? Promise.resolve(undefined)
        : ctx.db
            .select()
            .from(e2eePhrases)
            .where(
              and(
                eq(e2eePhrases.workspaceId, workspace.id),
                eq(e2eePhrases.epoch, workspace.keyEpoch),
              ),
            )
            .then((rows) => rows[0]),
    ]);

    const identities = await activeIdentities(ctx.db, users);
    const listed = rosterMembers(roster);
    const members = [...users].map((userId) => {
      const keyId = identities.get(userId)?.keyId ?? null;
      let grantedEpoch: number | null = null;
      for (const row of endorsed) {
        if (row.userId === userId && row.keyId === keyId && row.epoch !== null) {
          grantedEpoch = Math.max(grantedEpoch ?? 0, row.epoch);
        }
      }
      return {
        userId,
        role: userId === workspace.ownerId ? ("owner" as const) : ("member" as const),
        keyId,
        grantedEpoch,
      };
    });

    return {
      role: workspace.role,
      ownerId: workspace.ownerId,
      keyEpoch: workspace.keyEpoch,
      epochs: epochs.map(epochOutput),
      roster: roster
        ? {
            version: roster.version,
            body: toBase64Url(roster.body),
            signature: toBase64Url(roster.signature),
            signerKeyId: roster.signerKeyId,
          }
        : null,
      myGrants: myGrants.map(grantOutput),
      members,
      joinRequests: requests
        .filter((request) => owner || (request.source === "request" && listed.has(request.userId)))
        .map((request) => ({
          id: request.id,
          userId: request.userId,
          keyId: request.keyId,
          source: request.source,
          mac: request.mac ? toBase64Url(request.mac) : null,
          ownerSecret: request.ownerSecret ? toBase64Url(request.ownerSecret) : null,
          sourceId: request.sourceId,
          epoch: request.epoch,
          createdAt: request.createdAt.getTime(),
        })),
      phrase: phrase
        ? { epoch: phrase.epoch, phraseId: phrase.phraseId, wrapper: toBase64Url(phrase.wrapper) }
        : null,
      invites: invites.map((invite) => ({
        inviteId: invite.inviteId,
        invitedUserId: invite.invitedUserId,
        expiresAt: invite.expiresAt.getTime(),
      })),
    };
  }),

  /**
   * Epochs `fromEpoch..toEpoch` (at most {@link ARCHIVED_EPOCH_PAGE}) older than the roster window,
   * with the caller's grants of them. `prefixHash` is the server's claim for the archive chain
   * value before `fromEpoch` (`null` for epoch 1, whose prefix is fixed, or when unknown). Clients
   * verify everything against the signed roster archive (`verifyArchivedEpochs`).
   */
  workspaceArchivedEpochs: workspaceProcedure
    .input(z.object({ fromEpoch: positiveIntSchema, toEpoch: positiveIntSchema }))
    .output(workspaceArchivedEpochsSchema)
    .query(async ({ ctx, input }) => {
      const workspace = ctx.workspace;
      if (
        input.toEpoch < input.fromEpoch ||
        input.toEpoch - input.fromEpoch >= ARCHIVED_EPOCH_PAGE ||
        input.toEpoch > (workspace.keyEpoch ?? 0)
      ) {
        invalidKeys();
      }
      const [epochs, myGrants, previous] = await Promise.all([
        ctx.db
          .select()
          .from(e2eeWorkspaceEpochs)
          .where(
            and(
              eq(e2eeWorkspaceEpochs.workspaceId, workspace.id),
              gte(e2eeWorkspaceEpochs.epoch, input.fromEpoch),
              lte(e2eeWorkspaceEpochs.epoch, input.toEpoch),
            ),
          )
          .orderBy(asc(e2eeWorkspaceEpochs.epoch)),
        ctx.db
          .select()
          .from(e2eeWorkspaceGrants)
          .where(
            and(
              eq(e2eeWorkspaceGrants.workspaceId, workspace.id),
              eq(e2eeWorkspaceGrants.userId, ctx.identity.id),
              gte(e2eeWorkspaceGrants.epoch, input.fromEpoch),
              lte(e2eeWorkspaceGrants.epoch, input.toEpoch),
            ),
          )
          .orderBy(asc(e2eeWorkspaceGrants.epoch)),
        input.fromEpoch > 1
          ? ctx.db
              .select({ hash: e2eeWorkspaceEpochs.rosterArchiveHash })
              .from(e2eeWorkspaceEpochs)
              .where(
                and(
                  eq(e2eeWorkspaceEpochs.workspaceId, workspace.id),
                  eq(e2eeWorkspaceEpochs.epoch, input.fromEpoch - 1),
                ),
              )
              .then((rows) => rows[0])
          : Promise.resolve(undefined),
      ]);
      return {
        prefixHash: previous?.hash ?? null,
        epochs: epochs.map(epochOutput),
        myGrants: myGrants.map(grantOutput),
      };
    }),

  /** Creates the first key epoch of the owner's keyless workspace. */
  bootstrapWorkspaceKeys: ownedWorkspaceProcedure
    .input(workspaceKeysInputSchema)
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        if (workspace.keyEpoch !== null) invalidKeys();
        await insertWorkspaceEpoch(
          tx,
          workspace,
          input,
          ctx.admitRosterWorkers ?? undefined,
          ctx.secrets,
        );
      });
      await announceKeyChange(
        ctx.db,
        ctx.kv,
        ctx.workspace,
        true,
        ctx.notifyWorkspaceWorkers ?? undefined,
      );
    }),

  /**
   * Rotates both workspace keys (owner recovery, compromise). Open invites and join proofs belong
   * to the old epoch and are dropped. Member removal rotates through `workspaces.removeMember`.
   */
  rotateWorkspaceEpoch: ownedWorkspaceProcedure
    .input(workspaceKeysInputSchema)
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        if (workspace.keyEpoch === null) invalidKeys();
        await clearWorkspaceJoins(tx, workspace.id);
        await insertWorkspaceEpoch(
          tx,
          workspace,
          input,
          ctx.admitRosterWorkers ?? undefined,
          ctx.secrets,
        );
      });
      await announceKeyChange(
        ctx.db,
        ctx.kv,
        ctx.workspace,
        true,
        ctx.notifyWorkspaceWorkers ?? undefined,
      );
    }),

  /** Stores signed grants (owner grants, or a member's re-grant); see {@link storeGrants}. */
  addGrants: workspaceProcedure
    .input(z.object({ grants: z.array(grantInputSchema).max(MAX_GRANTS_PER_CALL) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        await storeGrants(tx, workspace, input.grants, ctx.identity.id);
      });
      await announceKeyChange(
        ctx.db,
        ctx.kv,
        ctx.workspace,
        false,
        ctx.notifyWorkspaceWorkers ?? undefined,
      );
    }),

  /** Publishes a strictly newer owner-signed roster for the current epoch. */
  publishRoster: ownedWorkspaceProcedure
    .input(z.object({ roster: rosterInputSchema }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        await storeRoster(
          tx,
          await lockWorkspace(tx, ctx.workspace.id),
          input.roster,
          undefined,
          ctx.admitRosterWorkers ?? undefined,
        );
      });
      await announceKeyChange(
        ctx.db,
        ctx.kv,
        ctx.workspace,
        false,
        ctx.notifyWorkspaceWorkers ?? undefined,
      );
    }),
};
