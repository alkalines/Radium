import { toBuffer } from "platform/db/bytes";
import {
  msDate,
  optBytes,
  optNumber,
  optString,
  reqBytes,
  reqNumber,
  reqString,
  rowWhere,
  tableRows,
} from "./convex-export";
import { addIssue, mapRow, noteRepair, type ImportContext } from "./plan";

/**
 * Account identities, bundles and trust stores, plus workspace key epochs, grants, rosters,
 * invites, phrases and join requests. All keys and boxes copy byte-for-byte (AAD binds the ids,
 * invariant 1). Records bound to a deleted user are unreachable and dropped with a count;
 * structural problems (missing workspace, duplicate natural keys) refuse the import. Worker key
 * records are mapped in `map-workers.ts`.
 */

export function mapIdentities(ctx: ImportContext): void {
  const imported = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_identities")) {
    const where = rowWhere("e2ee_identities", row);
    mapRow(ctx, where, () => {
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "identities dropped (user missing)");
        return;
      }
      const status = reqString(row, where, "status");
      if (status !== "pending" && status !== "active" && status !== "retired") {
        addIssue(ctx, where, `unknown identity status ${status}`);
        return;
      }
      imported.add(row._id);
      ctx.plan.identities.push({
        id: row._id,
        userId,
        keyId: reqString(row, where, "keyId"),
        suite: reqNumber(row, where, "suite"),
        encryptionPublicKey: toBuffer(reqBytes(row, where, "encryptionPublicKey")),
        signingPublicKey: toBuffer(reqBytes(row, where, "signingPublicKey")),
        secrets: toBuffer(reqBytes(row, where, "secrets")),
        selfSignature: toBuffer(reqBytes(row, where, "selfSignature")),
        recoveryWrapper: toBuffer(reqBytes(row, where, "recoveryWrapper")),
        status,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
        retiredAt: (() => {
          const retiredAt = optNumber(row, where, "retiredAt");
          return retiredAt === undefined ? null : msDate(retiredAt);
        })(),
      });
    });
  }

  const bundleKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_key_bundles")) {
    const where = rowWhere("e2ee_key_bundles", row);
    mapRow(ctx, where, () => {
      const userId = reqString(row, where, "userId");
      const identityId = reqString(row, where, "identity");
      if (!ctx.userIds.has(userId) || !imported.has(identityId)) {
        noteRepair(ctx, "key bundles dropped (user or identity missing)");
        return;
      }
      const credentialVersion = reqString(row, where, "credentialVersion");
      const key = `${userId}\0${credentialVersion}`;
      if (bundleKeys.has(key)) {
        addIssue(ctx, where, "duplicate key bundle for credential version");
        return;
      }
      bundleKeys.add(key);
      ctx.plan.keyBundles.push({
        id: row._id,
        userId,
        credentialVersion,
        identityId,
        passwordWrapper: toBuffer(reqBytes(row, where, "passwordWrapper")),
        createdAt: msDate(reqNumber(row, where, "createdAt")),
      });
    });
  }

  const trustUsers = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_trust_stores")) {
    const where = rowWhere("e2ee_trust_stores", row);
    mapRow(ctx, where, () => {
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "trust stores dropped (user missing)");
        return;
      }
      if (trustUsers.has(userId)) {
        addIssue(ctx, where, `duplicate trust store for user ${userId}`);
        return;
      }
      trustUsers.add(userId);
      ctx.plan.trustStores.push({
        userId,
        version: reqNumber(row, where, "version"),
        envelope: toBuffer(reqBytes(row, where, "envelope")),
        updatedAt: msDate(reqNumber(row, where, "updatedAt")),
      });
    });
  }
}

export function mapWorkspaceKeys(ctx: ImportContext): void {
  const epochs = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_workspace_epochs")) {
    const where = rowWhere("e2ee_workspace_epochs", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const createdBy = reqString(row, where, "createdBy");
      if (!ctx.userIds.has(createdBy)) {
        addIssue(ctx, where, `creator ${createdBy} is not in the export`);
        return;
      }
      const epoch = reqNumber(row, where, "epoch");
      const key = `${workspaceId}\0${epoch}`;
      if (epochs.has(key)) {
        addIssue(ctx, where, `duplicate epoch ${epoch} for workspace`);
        return;
      }
      epochs.add(key);
      ctx.plan.workspaceEpochs.push({
        id: row._id,
        workspaceId,
        epoch,
        suite: reqNumber(row, where, "suite"),
        memberKeyId: reqString(row, where, "memberKeyId"),
        memberPublicKey: toBuffer(reqBytes(row, where, "memberPublicKey")),
        ownerKeyId: reqString(row, where, "ownerKeyId"),
        ownerPublicKey: toBuffer(reqBytes(row, where, "ownerPublicKey")),
        createdBy,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
        rosterArchiveHash: optString(row, where, "rosterArchiveHash") ?? null,
      });
    });
  }

  // Epoch currency: a workspace's recorded current epoch must be its newest key epoch.
  const newestEpoch = new Map<string, number>();
  for (const row of ctx.plan.workspaceEpochs) {
    newestEpoch.set(row.workspaceId, Math.max(newestEpoch.get(row.workspaceId) ?? 0, row.epoch));
  }
  for (const workspace of ctx.plan.workspaces) {
    if (workspace.keyEpoch === null) continue;
    const newest = newestEpoch.get(workspace.id);
    if (newest !== undefined && workspace.keyEpoch !== newest) {
      addIssue(
        ctx,
        `workspaces:${workspace.id}`,
        `workspace keyEpoch ${workspace.keyEpoch} is not its newest key epoch ${newest}`,
      );
    }
  }

  const grantKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_workspace_grants")) {
    const where = rowWhere("e2ee_workspace_grants", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      const epoch = reqNumber(row, where, "epoch");
      if (!epochs.has(`${workspaceId}\0${epoch}`)) {
        addIssue(ctx, where, `grant for missing epoch ${epoch}`);
        return;
      }
      const userId = reqString(row, where, "userId");
      const granterUserId = reqString(row, where, "granterUserId");
      if (!ctx.userIds.has(userId) || !ctx.userIds.has(granterUserId)) {
        noteRepair(ctx, "workspace grants dropped (user missing)");
        return;
      }
      const purpose = reqString(row, where, "purpose");
      if (purpose !== "member" && purpose !== "owner") {
        addIssue(ctx, where, `unknown grant purpose ${purpose}`);
        return;
      }
      const key = `${workspaceId}\0${userId}\0${epoch}\0${purpose}`;
      if (grantKeys.has(key)) {
        addIssue(ctx, where, "duplicate workspace grant");
        return;
      }
      grantKeys.add(key);
      ctx.plan.workspaceGrants.push({
        id: row._id,
        workspaceId,
        epoch,
        purpose,
        userId,
        recipientKeyId: reqString(row, where, "recipientKeyId"),
        granterUserId,
        granterKeyId: reqString(row, where, "granterKeyId"),
        sealed: toBuffer(reqBytes(row, where, "sealed")),
        signature: toBuffer(reqBytes(row, where, "signature")),
        createdAt: msDate(reqNumber(row, where, "createdAt")),
      });
    });
  }

  const rosterKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_rosters")) {
    const where = rowWhere("e2ee_rosters", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const version = reqNumber(row, where, "version");
      const key = `${workspaceId}\0${version}`;
      if (rosterKeys.has(key)) {
        addIssue(ctx, where, `duplicate roster version ${version}`);
        return;
      }
      rosterKeys.add(key);
      ctx.plan.rosters.push({
        id: row._id,
        workspaceId,
        version,
        body: toBuffer(reqBytes(row, where, "body")),
        signature: toBuffer(reqBytes(row, where, "signature")),
        signerKeyId: reqString(row, where, "signerKeyId"),
        createdAt: msDate(reqNumber(row, where, "createdAt")),
      });
    });
  }

  const inviteIds = new Set<string>();
  const inviteUsers = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_invites")) {
    const where = rowWhere("e2ee_invites", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const invitedUserId = reqString(row, where, "invitedUserId");
      const createdBy = reqString(row, where, "createdBy");
      if (!ctx.userIds.has(invitedUserId) || !ctx.userIds.has(createdBy)) {
        noteRepair(ctx, "invites dropped (user missing)");
        return;
      }
      const inviteId = reqString(row, where, "inviteId");
      if (inviteIds.has(inviteId)) {
        addIssue(ctx, where, "duplicate invite id");
        return;
      }
      const userKey = `${workspaceId}\0${invitedUserId}`;
      if (inviteUsers.has(userKey)) {
        addIssue(ctx, where, "duplicate open invite for member");
        return;
      }
      inviteIds.add(inviteId);
      inviteUsers.add(userKey);
      ctx.plan.invites.push({
        id: row._id,
        workspaceId,
        inviteId,
        invitedUserId,
        epoch: reqNumber(row, where, "epoch"),
        sealed: toBuffer(reqBytes(row, where, "sealed")),
        ownerSecret: toBuffer(reqBytes(row, where, "ownerSecret")),
        createdBy,
        expiresAt: msDate(reqNumber(row, where, "expiresAt")),
      });
    });
  }

  const phraseKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_phrases")) {
    const where = rowWhere("e2ee_phrases", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const createdBy = reqString(row, where, "createdBy");
      if (!ctx.userIds.has(createdBy)) {
        noteRepair(ctx, "phrases dropped (creator missing)");
        return;
      }
      const epoch = reqNumber(row, where, "epoch");
      const key = `${workspaceId}\0${epoch}`;
      if (phraseKeys.has(key)) {
        addIssue(ctx, where, `duplicate phrase for epoch ${epoch}`);
        return;
      }
      phraseKeys.add(key);
      ctx.plan.phrases.push({
        id: row._id,
        workspaceId,
        epoch,
        phraseId: reqString(row, where, "phraseId"),
        wrapper: toBuffer(reqBytes(row, where, "wrapper")),
        ownerSecret: toBuffer(reqBytes(row, where, "ownerSecret")),
        createdBy,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
      });
    });
  }

  const joinKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_join_requests")) {
    const where = rowWhere("e2ee_join_requests", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "join requests dropped (user missing)");
        return;
      }
      const source = reqString(row, where, "source");
      if (source !== "invite" && source !== "phrase" && source !== "request") {
        addIssue(ctx, where, `unknown join request source ${source}`);
        return;
      }
      const keyId = reqString(row, where, "keyId");
      const key = `${workspaceId}\0${userId}\0${keyId}`;
      if (joinKeys.has(key)) {
        addIssue(ctx, where, "duplicate join request for identity");
        return;
      }
      joinKeys.add(key);
      const epoch = optNumber(row, where, "epoch");
      ctx.plan.joinRequests.push({
        id: row._id,
        workspaceId,
        userId,
        keyId,
        source,
        mac: (() => {
          const mac = optBytes(row, where, "mac");
          return mac === undefined ? null : toBuffer(mac);
        })(),
        ownerSecret: (() => {
          const ownerSecret = optBytes(row, where, "ownerSecret");
          return ownerSecret === undefined ? null : toBuffer(ownerSecret);
        })(),
        sourceId: optString(row, where, "sourceId") ?? null,
        epoch: epoch ?? null,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
      });
    });
  }
}
