import type {
  ModelArchitecture,
  ModelDefaultParameters,
  ModelFeatures,
} from "contracts/gateway/models";

import {
  creationDate,
  msDate,
  optBool,
  optNumber,
  optString,
  reqBool,
  reqNumber,
  reqString,
  rowWhere,
  tableRows,
} from "./convex-export";
import { addIssue, mapRow, noteRepair, type ImportContext } from "./plan";

/**
 * Better Auth tables (`betterAuth:*` component export) into the Drizzle auth schema. User ids and
 * OPAQUE fields (`registrationRecord`, credential version/stretching, classic `password`) copy
 * verbatim — sign-in keeps working unchanged. Sessions copy while unexpired so browsers stay
 * signed in across the cutover (the operator keeps `BETTER_AUTH_SECRET`); the component `jwks`
 * and `rateLimit` tables are not carried (the new server removed the `convex()` plugin and keeps
 * rate limits in Valkey).
 */

export function mapUsers(ctx: ImportContext): void {
  const emails = new Map<string, string>();
  for (const row of tableRows(ctx.data, "betterAuth:user")) {
    const where = rowWhere("user", row);
    mapRow(ctx, where, () => {
      const email = reqString(row, where, "email");
      const key = email.toLowerCase();
      const existing = emails.get(key);
      if (existing !== undefined) {
        addIssue(ctx, where, `email ${email} duplicates user ${existing}`);
        return;
      }
      emails.set(key, row._id);
      ctx.plan.users.push({
        id: row._id,
        name: reqString(row, where, "name"),
        email,
        emailVerified: optBool(row, where, "emailVerified", false),
        image: optString(row, where, "image") ?? null,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
        updatedAt: msDate(reqNumber(row, where, "updatedAt")),
      });
    });
  }
}

export function mapSessions(ctx: ImportContext): void {
  const tokens = new Set<string>();
  for (const row of tableRows(ctx.data, "betterAuth:session")) {
    const where = rowWhere("session", row);
    mapRow(ctx, where, () => {
      const expiresAt = reqNumber(row, where, "expiresAt");
      if (expiresAt <= ctx.now) {
        noteRepair(ctx, "sessions dropped (expired)");
        return;
      }
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "sessions dropped (user missing)");
        return;
      }
      const token = reqString(row, where, "token");
      if (tokens.has(token)) {
        addIssue(ctx, where, "duplicate session token");
        return;
      }
      tokens.add(token);
      ctx.plan.sessions.push({
        id: row._id,
        expiresAt: msDate(expiresAt),
        token,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
        updatedAt: msDate(reqNumber(row, where, "updatedAt")),
        ipAddress: optString(row, where, "ipAddress") ?? null,
        userAgent: optString(row, where, "userAgent") ?? null,
        userId,
      });
    });
  }
}

export function mapAccounts(ctx: ImportContext): void {
  const keys = new Set<string>();
  for (const row of tableRows(ctx.data, "betterAuth:account")) {
    const where = rowWhere("account", row);
    mapRow(ctx, where, () => {
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "accounts dropped (user missing)");
        return;
      }
      const providerId = reqString(row, where, "providerId");
      const accountId = reqString(row, where, "accountId");
      const key = `${providerId}\0${accountId}`;
      if (keys.has(key)) {
        addIssue(ctx, where, `duplicate account (${providerId}, ${accountId})`);
        return;
      }
      keys.add(key);
      const tokenExpiry = (field: string) => {
        const value = optNumber(row, where, field);
        return value === undefined ? null : msDate(value);
      };
      ctx.plan.accounts.push({
        id: row._id,
        accountId,
        providerId,
        userId,
        accessToken: optString(row, where, "accessToken") ?? null,
        refreshToken: optString(row, where, "refreshToken") ?? null,
        idToken: optString(row, where, "idToken") ?? null,
        accessTokenExpiresAt: tokenExpiry("accessTokenExpiresAt"),
        refreshTokenExpiresAt: tokenExpiry("refreshTokenExpiresAt"),
        scope: optString(row, where, "scope") ?? null,
        password: optString(row, where, "password") ?? null,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
        updatedAt: msDate(reqNumber(row, where, "updatedAt")),
        registrationRecord: optString(row, where, "registrationRecord") ?? null,
        opaqueCredentialVersion: optString(row, where, "opaqueCredentialVersion") ?? null,
        opaqueKeyStretching: optString(row, where, "opaqueKeyStretching") ?? null,
      });
    });
  }
}

export function mapVerifications(ctx: ImportContext): void {
  for (const row of tableRows(ctx.data, "betterAuth:verification")) {
    const where = rowWhere("verification", row);
    mapRow(ctx, where, () => {
      const expiresAt = reqNumber(row, where, "expiresAt");
      if (expiresAt <= ctx.now) {
        noteRepair(ctx, "verifications dropped (expired)");
        return;
      }
      ctx.plan.verifications.push({
        id: row._id,
        identifier: reqString(row, where, "identifier"),
        value: reqString(row, where, "value"),
        expiresAt: msDate(expiresAt),
        createdAt: msDate(reqNumber(row, where, "createdAt")),
        updatedAt: msDate(reqNumber(row, where, "updatedAt")),
      });
    });
  }
}

/** Global model authors and models, copied verbatim (`launch_date` is epoch ms). */
export function mapAuthorsAndModels(ctx: ImportContext): void {
  const slugs = new Set<string>();
  const authorIds = new Set<string>();
  for (const row of tableRows(ctx.data, "authors")) {
    const where = rowWhere("authors", row);
    mapRow(ctx, where, () => {
      const slug = reqString(row, where, "slug");
      if (slugs.has(slug)) {
        addIssue(ctx, where, `duplicate author slug ${slug}`);
        return;
      }
      slugs.add(slug);
      authorIds.add(row._id);
      ctx.plan.authors.push({
        id: row._id,
        slug,
        name: reqString(row, where, "name"),
        createdAt: creationDate(row),
      });
    });
  }

  const modelSlugs = new Set<string>();
  for (const row of tableRows(ctx.data, "models")) {
    const where = rowWhere("models", row);
    mapRow(ctx, where, () => {
      const slug = reqString(row, where, "slug");
      if (modelSlugs.has(slug)) {
        addIssue(ctx, where, `duplicate model slug ${slug}`);
        return;
      }
      modelSlugs.add(slug);
      const features = row.features;
      const architecture = row.architecture;
      if (typeof features !== "object" || features === null || Array.isArray(features)) {
        addIssue(ctx, where, "features must be an object");
        return;
      }
      if (
        typeof architecture !== "object" ||
        architecture === null ||
        Array.isArray(architecture)
      ) {
        addIssue(ctx, where, "architecture must be an object");
        return;
      }
      const authorId = reqString(row, where, "author");
      if (!authorIds.has(authorId)) {
        addIssue(ctx, where, `author ${authorId} is not in the export`);
        return;
      }
      const type = reqString(row, where, "type");
      if (
        type !== "chat" &&
        type !== "embedding" &&
        type !== "decisions" &&
        type !== "image-generation"
      ) {
        addIssue(ctx, where, `unknown model type ${type}`);
        return;
      }
      ctx.plan.models.push({
        id: row._id,
        slug,
        name: reqString(row, where, "name"),
        authorId,
        launchDate: msDate(reqNumber(row, where, "launch_date")),
        type,
        description: reqString(row, where, "description"),
        warning: optString(row, where, "warning") ?? null,
        modelWeights: optString(row, where, "model_weights") ?? null,
        reasoning: reqBool(row, where, "reasoning"),
        // Verbatim documents: the Convex validators and the server contracts are the same shapes.
        features: features as ModelFeatures,
        architecture: architecture as ModelArchitecture,
        defaultParameters: (row.default_parameters ?? null) as ModelDefaultParameters | null,
        createdAt: creationDate(row),
      });
    });
  }
}
