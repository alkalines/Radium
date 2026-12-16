import { TRPCError } from "@trpc/server";
import {
  ACP_AGENT_DEFINITIONS_MAX,
  acpAgentAuthorizationInputSchema,
  acpAgentCapabilitiesSchema,
  acpAgentDefaultsSchema,
  acpAgentDefinitionError,
  acpAgentDefinitionSchema,
  type AcpAgentDefinition,
  acpAgentDefinitionWireSchema,
  acpAgentReportSchema,
  acpProviderReportSchema,
  acpAgentSourceSchema,
  acpAgentStatusSchema,
  acpAuthMethodSchema,
  sandboxReasonSchema,
} from "contracts/acp/contract";
import { workerIdSchema } from "contracts/worker/chat-tools";
import { and, asc, eq, notInArray, sql } from "drizzle-orm";
import { acpAgentDefinitionStatement, toBase64Url } from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { type AcpAgentRow, acpAgents, workerAgents } from "../db/schema/acp";
import { lockWorkspace } from "platform/e2ee/policy";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { notifyWorkspaceWorkers } from "../workers/downlink";
import { workerProcedure } from "../workers/procedures";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { verifyUserSignature } from "./policy";

/*
 * ACP agent definitions (owner-managed launch configuration, signed by the owner), the ACP
 * registry, and each Worker's availability report (docs/deprecated/ACP/Agents.md).
 */

/** How far ahead of the server clock an authorization's `issuedAt` may be. */
const ISSUED_AT_SKEW_MS = 5 * 60_000;

function definitionFields(row: AcpAgentRow): AcpAgentDefinition {
  return {
    agentId: row.agentId,
    name: row.name,
    command: row.command,
    args: row.args,
    env: row.env,
    ...(row.gateway ? { gateway: row.gateway } : {}),
    ...(row.sandbox ? { sandbox: row.sandbox } : {}),
    enabled: row.enabled,
    source: row.source,
    ...(row.icon !== null ? { icon: row.icon } : {}),
    ...(row.version !== null ? { version: row.version } : {}),
  };
}

function definitionWire(row: AcpAgentRow) {
  return {
    ...definitionFields(row),
    authorization: {
      issuedAt: row.authorizationIssuedAt,
      signerKeyId: row.authorizationSignerKeyId,
      signature: toBase64Url(row.authorizationSignature),
    },
  };
}

const definitionView = acpAgentDefinitionWireSchema.extend({
  id: z.string(),
  updatedAt: z.number(),
});

/** One Worker's report of one agent, as the owner reads it. */
const agentReportView = z.object({
  workerId: z.string(),
  agentId: z.string(),
  name: z.string(),
  version: z.string(),
  icon: z.string().optional(),
  source: acpAgentSourceSchema,
  status: acpAgentStatusSchema,
  capabilities: acpAgentCapabilitiesSchema,
  authMethods: z.array(acpAuthMethodSchema),
  providers: z.array(acpProviderReportSchema).max(32).optional(),
  defaults: acpAgentDefaultsSchema.optional(),
  sandbox: z.object({ available: z.boolean(), reason: sandboxReasonSchema.optional() }).optional(),
  sessionsSync: z
    .object({
      status: z.enum(["running", "done", "failed"]),
      at: z.number(),
      count: z.number().optional(),
      truncated: z.boolean().optional(),
      error: z.string().optional(),
    })
    .optional(),
  checkedAt: z.number(),
});

/** An entry of the ACP registry, normalized for the settings form. */
const registryAgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string().optional(),
  icon: z.string().optional(),
  launch: z
    .object({
      command: z.string(),
      args: z.array(z.string()),
      env: z.array(z.object({ name: z.string(), value: z.string() })),
    })
    .optional(),
  pathCommand: z.object({ command: z.string(), args: z.array(z.string()) }).optional(),
});
export type RegistryAgent = z.infer<typeof registryAgentSchema>;

const REGISTRY_ENTRIES_MAX = 200;
const REGISTRY_BYTES_MAX = 1024 * 1024;
const REGISTRY_TIMEOUT_MS = 10_000;
const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function launchFields(value: Record<string, unknown>) {
  const args = value.args === undefined ? [] : value.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) return null;
  const envRecord = value.env === undefined ? {} : record(value.env);
  if (!envRecord || Object.values(envRecord).some((item) => typeof item !== "string")) return null;
  return {
    args: args as string[],
    env: Object.entries(envRecord).map(([name, value]) => ({ name, value: value as string })),
  };
}

/** Pure registry boundary: malformed or unsafe launch entries never reach the settings form. */
export function normalizeRegistryAgents(value: unknown): RegistryAgent[] {
  const registry = record(value);
  if (!registry || typeof registry.version !== "string" || !Array.isArray(registry.agents)) {
    return [];
  }
  const result: RegistryAgent[] = [];
  const seen = new Set<string>();
  for (const raw of registry.agents.slice(0, REGISTRY_ENTRIES_MAX)) {
    const entry = record(raw);
    if (
      !entry ||
      typeof entry.id !== "string" ||
      seen.has(entry.id) ||
      typeof entry.name !== "string" ||
      typeof entry.version !== "string" ||
      !entry.version.trim() ||
      (entry.description !== undefined && typeof entry.description !== "string") ||
      (entry.icon !== undefined && typeof entry.icon !== "string")
    ) {
      continue;
    }
    const distribution = record(entry.distribution);
    if (!distribution) continue;

    let launch: RegistryAgent["launch"];
    let pathCommand: RegistryAgent["pathCommand"];
    for (const command of ["npx", "uvx"] as const) {
      const dist = record(distribution[command]);
      if (
        !dist ||
        typeof dist.package !== "string" ||
        !dist.package.trim() ||
        dist.package.startsWith("-")
      ) {
        continue;
      }
      const fields = launchFields(dist);
      if (!fields) continue;
      launch = {
        command,
        args: [...(command === "npx" ? ["-y"] : []), dist.package, ...fields.args],
        env: fields.env,
      };
      break;
    }
    if (!launch) {
      const binary = record(distribution.binary);
      if (binary) {
        // A PATH hint, not a download: prefer portable Unix names over Windows' .exe variants.
        const platforms = ["linux-x86_64", "linux-aarch64", "darwin-aarch64", "darwin-x86_64"];
        const candidates = [
          ...platforms.map((platform) => binary[platform]),
          ...Object.values(binary),
        ];
        for (const candidate of candidates) {
          const dist = record(candidate);
          if (!dist || typeof dist.cmd !== "string") continue;
          const fields = launchFields(dist);
          const command = dist.cmd.replaceAll("\\", "/").split("/").at(-1);
          if (!fields || !command || command === "." || command === "..") continue;
          pathCommand = { command, args: fields.args };
          break;
        }
      }
    }
    if (!launch && !pathCommand) continue;

    const command = launch ?? { ...pathCommand!, env: [] };
    const error = acpAgentDefinitionError({
      agentId: entry.id,
      name: entry.name,
      ...command,
      enabled: true,
      source: "registry",
    });
    if (error) continue;
    result.push({
      id: entry.id,
      name: entry.name.trim(),
      version: entry.version,
      ...(entry.description !== undefined ? { description: entry.description as string } : {}),
      ...(entry.icon !== undefined ? { icon: entry.icon as string } : {}),
      ...(launch ? { launch } : { pathCommand }),
    });
    seen.add(entry.id);
  }
  return result;
}

/** Reads the registry with the size and time bounds above. */
async function fetchRegistry(): Promise<unknown> {
  const response = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
  if (!response.ok || !response.body) {
    throw new TRPCError({ code: "BAD_GATEWAY", message: "The ACP registry could not be fetched." });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > REGISTRY_BYTES_MAX) {
        await reader.cancel();
        throw new TRPCError({ code: "BAD_GATEWAY", message: "The ACP registry is too large." });
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(text);
}

/** After a definition change: the owner's list, and every Worker re-reads its definitions. */
async function announceDefinitions(
  ctx: { db: Database; kv: Kv },
  workspace: { id: string; ownerId: string },
) {
  await Promise.all([
    invalidate(
      ctx.kv,
      [workspace.ownerId],
      [{ path: ["acp", "definitions"], input: { workspace: workspace.id } }],
    ),
    notifyWorkspaceWorkers(ctx.db, ctx.kv, workspace.id, "acp-definitions"),
  ]);
}

/** Owner procedures of the `acp` router. */
export const acpAgentProcedures = {
  /** The workspace's launch definitions, by name. Owner only. */
  definitions: ownedWorkspaceProcedure.output(z.array(definitionView)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(acpAgents)
      .where(eq(acpAgents.workspaceId, ctx.workspace.id))
      .orderBy(asc(acpAgents.name), asc(acpAgents.agentId))
      .limit(ACP_AGENT_DEFINITIONS_MAX);
    return rows.map((row) => ({
      id: row.id,
      ...definitionWire(row),
      updatedAt: row.updatedAt.getTime(),
    }));
  }),

  /**
   * Creates or replaces a definition. It must carry the owner's authorization over exactly the
   * stored (trimmed) definition, issued later than the one it replaces: paired Workers launch
   * nothing else. Agent ids are immutable (Sessions keep their binding). At most 64 per workspace.
   */
  saveDefinition: ownedWorkspaceProcedure
    .input(
      z.object({
        id: z.string().min(1).max(64).optional(),
        definition: acpAgentDefinitionSchema,
        authorization: acpAgentAuthorizationInputSchema,
      }),
    )
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const message = acpAgentDefinitionError(input.definition);
      if (message) throw new TRPCError({ code: "BAD_REQUEST", message });
      if (ctx.workspace.keyEpoch === null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Set up workspace keys before adding agents.",
        });
      }
      const definition = {
        ...input.definition,
        name: input.definition.name.trim(),
        command: input.definition.command.trim(),
      };
      const { authorization } = input;
      if (authorization.issuedAt > Date.now() + ISSUED_AT_SKEW_MS) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid signature." });
      }
      await verifyUserSignature(ctx.db, {
        userId: ctx.workspace.ownerId,
        signerKeyId: authorization.signerKeyId,
        signature: authorization.signature,
        message: acpAgentDefinitionStatement({
          workspaceId: ctx.workspace.id,
          issuedAt: authorization.issuedAt,
          definition,
        }),
      });

      const columns = {
        agentId: definition.agentId,
        name: definition.name,
        command: definition.command,
        args: definition.args,
        env: definition.env,
        gateway: definition.gateway ?? null,
        sandbox: definition.sandbox ?? null,
        enabled: definition.enabled,
        source: definition.source,
        icon: definition.icon ?? null,
        version: definition.version ?? null,
        authorizationIssuedAt: authorization.issuedAt,
        authorizationSignerKeyId: authorization.signerKeyId,
        authorizationSignature: toBuffer(authorization.signature),
        updatedAt: new Date(),
      };
      const id = await ctx.db.transaction(async (tx) => {
        // Serializes the cap against concurrent saves.
        await lockWorkspace(tx, ctx.workspace.id);
        if (input.id) {
          const [existing] = await tx
            .select()
            .from(acpAgents)
            .where(and(eq(acpAgents.id, input.id), eq(acpAgents.workspaceId, ctx.workspace.id)));
          if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found." });
          if (existing.agentId !== definition.agentId) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Agent IDs cannot be changed." });
          }
          if (authorization.issuedAt <= existing.authorizationIssuedAt) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "This agent was changed elsewhere; reload and save again.",
            });
          }
          await tx.update(acpAgents).set(columns).where(eq(acpAgents.id, existing.id));
          return existing.id;
        }

        const [stored] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(acpAgents)
          .where(eq(acpAgents.workspaceId, ctx.workspace.id));
        if ((stored?.count ?? 0) >= ACP_AGENT_DEFINITIONS_MAX) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `A workspace supports at most ${ACP_AGENT_DEFINITIONS_MAX} agents.`,
          });
        }
        const [inserted] = await tx
          .insert(acpAgents)
          .values({ id: newId(), workspaceId: ctx.workspace.id, ...columns })
          .onConflictDoNothing()
          .returning({ id: acpAgents.id });
        if (!inserted) {
          throw new TRPCError({ code: "CONFLICT", message: "This agent ID already exists." });
        }
        return inserted.id;
      });
      await announceDefinitions(ctx, ctx.workspace);
      return { id };
    }),

  /** Deletes a definition; existing Sessions keep their binding and fail new prompts. Owner only. */
  deleteDefinition: ownedWorkspaceProcedure
    .input(z.object({ id: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const deleted = await ctx.db
        .delete(acpAgents)
        .where(and(eq(acpAgents.id, input.id), eq(acpAgents.workspaceId, ctx.workspace.id)))
        .returning({ id: acpAgents.id });
      if (deleted.length === 0)
        throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found." });
      await announceDefinitions(ctx, ctx.workspace);
    }),

  /** The public ACP registry, normalized (1 MiB, 10 s, 200 entries). Owner only. */
  registry: ownedWorkspaceProcedure
    .output(z.array(registryAgentSchema))
    .query(async () => normalizeRegistryAgents(await fetchRegistry())),

  /** Every Worker's report of the workspace's agents (or one Worker's). Owner only. */
  agents: ownedWorkspaceProcedure
    .input(z.object({ worker: workerIdSchema.optional() }))
    .output(z.array(agentReportView))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(workerAgents)
        .where(
          and(
            eq(workerAgents.workspaceId, ctx.workspace.id),
            input.worker ? eq(workerAgents.workerId, input.worker) : undefined,
          ),
        )
        .limit(256);
      return rows.map((row) => ({
        workerId: row.workerId,
        agentId: row.agentId,
        name: row.name,
        version: row.version,
        ...(row.icon !== null ? { icon: row.icon } : {}),
        source: row.source,
        status: row.status,
        capabilities: row.capabilities,
        authMethods: row.authMethods,
        ...(row.providers ? { providers: row.providers } : {}),
        ...(row.defaults ? { defaults: row.defaults } : {}),
        ...(row.sandboxAvailable !== null
          ? {
              sandbox: {
                available: row.sandboxAvailable,
                ...(row.sandboxReason ? { reason: row.sandboxReason } : {}),
              },
            }
          : {}),
        ...(row.sessionsSync ? { sessionsSync: row.sessionsSync } : {}),
        checkedAt: row.checkedAt.getTime(),
      }));
    }),
};

/** Machine procedures of the `worker.acp` router. */
export const acpAgentMachineProcedures = {
  /**
   * Every definition of the Worker's workspace with its owner authorization, disabled ones too
   * (they advance the Worker's high-water mark before it stops the agent).
   */
  definitions: workerProcedure
    .output(z.array(acpAgentDefinitionWireSchema))
    .query(async ({ ctx }) => {
      const rows = await ctx.db
        .select()
        .from(acpAgents)
        .where(eq(acpAgents.workspaceId, ctx.worker.workspaceId))
        .limit(ACP_AGENT_DEFINITIONS_MAX);
      return rows.map(definitionWire);
    }),

  /** The workspace's routable Gateway models, for a Gateway-profile agent's environment. */
  gatewayModels: workerProcedure
    .output(
      z.array(
        z.object({
          slug: z.string(),
          name: z.string(),
          context: z.number().optional(),
          output: z.number().optional(),
        }),
      ),
    )
    .query(async ({ ctx }) => {
      // The routable set is gateway-owned and arrives through the host's read port; without the
      // port a Gateway-profile agent simply gets no models in its environment.
      if (!ctx.routableModelList) return [];
      return ctx.routableModelList(ctx.db, ctx.worker.workspaceId);
    }),

  /**
   * Replaces this Worker's agent catalog. Defaults a report omits are kept from the previous one
   * (probe-only reports); the stored defaults of every agent are returned.
   */
  reportAgents: workerProcedure
    .input(z.object({ agents: z.array(acpAgentReportSchema).max(ACP_AGENT_DEFINITIONS_MAX) }))
    .output(z.record(z.string(), acpAgentDefaultsSchema))
    .mutation(async ({ ctx, input }) => {
      const ids = input.agents.map((agent) => agent.agentId);
      if (new Set(ids).size !== ids.length) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Repeated agent." });
      }
      const workerId = ctx.worker.id;
      const stored = await ctx.db.transaction(async (tx) => {
        await tx
          .delete(workerAgents)
          .where(
            and(
              eq(workerAgents.workerId, workerId),
              ids.length > 0 ? notInArray(workerAgents.agentId, ids) : undefined,
            ),
          );
        if (input.agents.length === 0) return [];
        return tx
          .insert(workerAgents)
          .values(
            input.agents.map((agent) => ({
              workerId,
              agentId: agent.agentId,
              workspaceId: ctx.worker.workspaceId,
              name: agent.name,
              version: agent.version,
              icon: agent.icon ?? null,
              source: agent.source,
              status: agent.status,
              capabilities: agent.capabilities,
              authMethods: agent.authMethods,
              providers: agent.providers ?? null,
              defaults: agent.defaults ?? null,
              sandboxAvailable: agent.sandbox?.available ?? null,
              sandboxReason: agent.sandbox?.reason ?? null,
              checkedAt: new Date(),
            })),
          )
          .onConflictDoUpdate({
            target: [workerAgents.workerId, workerAgents.agentId],
            set: {
              name: sql`excluded.name`,
              version: sql`excluded.version`,
              icon: sql`excluded.icon`,
              source: sql`excluded.source`,
              status: sql`excluded.status`,
              capabilities: sql`excluded.capabilities`,
              authMethods: sql`excluded.auth_methods`,
              providers: sql`excluded.providers`,
              defaults: sql`coalesce(excluded.defaults, ${workerAgents.defaults})`,
              sandboxAvailable: sql`excluded.sandbox_available`,
              sandboxReason: sql`excluded.sandbox_reason`,
              checkedAt: sql`excluded.checked_at`,
            },
          })
          .returning({ agentId: workerAgents.agentId, defaults: workerAgents.defaults });
      });
      await invalidate(
        ctx.kv,
        [ctx.worker.ownerId],
        [{ path: ["acp", "agents"], input: { workspace: ctx.worker.workspaceId } }],
      );
      return Object.fromEntries(
        stored.flatMap((row) => (row.defaults ? [[row.agentId, row.defaults]] : [])),
      );
    }),
};

/** One Worker's report of one agent, for policy checks of commands and Sessions. */
export async function findWorkerAgent(db: Database, workerId: string, agentId: string) {
  const [row] = await db
    .select()
    .from(workerAgents)
    .where(and(eq(workerAgents.workerId, workerId), eq(workerAgents.agentId, agentId)));
  return row ?? null;
}

/** The workspace's definition of `agentId`, or `null`. */
export async function findDefinition(db: Database, workspaceId: string, agentId: string) {
  const [row] = await db
    .select()
    .from(acpAgents)
    .where(and(eq(acpAgents.workspaceId, workspaceId), eq(acpAgents.agentId, agentId)));
  return row ? definitionFields(row) : null;
}
