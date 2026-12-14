import { CAPSULE_BYTES, SIGNATURE_BYTES } from "radium-crypto";
import { z } from "zod";

import { bytesField, keyIdSchema } from "../e2ee/account";
import { boxField, userIdSchema } from "../e2ee/keys";
import { validChatWorkerDirectory } from "../worker/chat-tools";
import { sandboxReasonSchema } from "../worker/presence";

/*
 * ACP relay contract shared by the server, the Worker and Chatroom (docs/deprecated/ACP/Transport.md).
 *
 * The Worker is the ACP client: raw JSON-RPC never leaves it. It normalizes agent output into
 * timeline ops (below) and relays them as sealed frames on the live log; durable intent travels as
 * signed, sealed commands (browser → Worker) and sealed interactions (agent requests answered in
 * Chatroom). Every ACP chat is end-to-end encrypted: the server stores and relays boxes it cannot
 * open, plus the operational metadata listed here. Nothing here contains agent credentials.
 *
 * Bytes travel as base64url strings; input schemas parse them to `Uint8Array`.
 */

// ---------------------------------------------------------------------------------------------
// Bounds and timing
// ---------------------------------------------------------------------------------------------

/** Largest serialized ops payload of one frame (UTF-8 bytes) before sealing. */
export const ACP_FRAME_BYTES = 32 * 1024;
/** Frames one `appendFrames` call may carry. */
export const ACP_FRAMES_PER_APPEND = 8;
/** Budget of the snapshot that opens a warm epoch: the current turn plus the latest items. */
export const ACP_SNAPSHOT_BYTES = 64 * 1024;
/** Past this many frame bytes in one epoch, the Worker starts a new epoch at the next turn end. */
export const ACP_EPOCH_ROLLOVER_BYTES = 1024 * 1024;
/** Per-item cap for tool content and raw input/output; the rest stays in the agent. */
export const ACP_ITEM_CONTENT_BYTES = 256 * 1024;
/** Largest accepted prompt payload (UTF-8 bytes of its JSON). */
export const ACP_PROMPT_BYTES = 64 * 1024;
/** Largest serialized interaction request (permission content, elicitation schema). */
export const ACP_INTERACTION_REQUEST_BYTES = 32 * 1024;
/** Most items one history page may return. */
export const ACP_HISTORY_PAGE_ITEMS = 200;
/** Most items one history request streams, as consecutive pages (the Worker caches 8 MiB). */
export const ACP_HISTORY_REQUEST_ITEMS = 10_000;
/**
 * Item bytes one history page may carry (one larger item still goes alone). Must stay well under
 * the relay's 1 MiB outage buffer, which would otherwise drop the page and restart the epoch.
 */
export const ACP_HISTORY_PAGE_BYTES = 256 * 1024;
/** Maximum agent sessions indexed by one sync; writes are sent in bounded chunks. */
export const ACP_AGENT_SESSIONS_MAX = 2000;
export const ACP_AGENT_SESSIONS_SYNC_CHUNK = 200;
/** Most warm (streaming) Sessions per Worker; opening one more is refused until others cool. */
export const ACP_WARM_SESSIONS_MAX = 64;

/** A warm Session goes cold this long after its last viewer left. */
export const ACP_COLD_AFTER_MS = 5 * 60_000;
/** An open viewer stream renews its Session's warmth this often. */
export const ACP_WARM_REFRESH_MS = 60_000;
/** Frames of a superseded epoch are kept this long after the switch. */
export const ACP_SUPERSEDED_EPOCH_MS = 60_000;
/** Finished command rows are pruned this long after they finish. */
export const ACP_COMMAND_RETENTION_MS = 5 * 60_000;
/** Commands a Worker never claimed expire after this long (`close`/`delete` outlive their chat). */
export const ACP_COMMAND_EXPIRY_MS = 7 * 24 * 60 * 60_000;
/** Resolved interaction rows are pruned this long after resolution. */
export const ACP_INTERACTION_RETENTION_MS = 10 * 60_000;

// ---------------------------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------------------------

/** Agent IDs: registry ids or owner-chosen custom ids. */
export const ACP_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Whether `id` is a well-formed agent id. */
export function validAcpAgentId(id: string): boolean {
  return ACP_AGENT_ID_PATTERN.test(id);
}

/** Bounded opaque identifier (ACP session ids, option ids, client ids, request keys). */
export function validAcpToken(value: string, maxLength = 256): boolean {
  return value.length > 0 && value.length <= maxLength && !value.includes("\0");
}

/** UTF-8 byte length of a string, used for every bound above. */
export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export const acpAgentIdSchema = z.string().regex(ACP_AGENT_ID_PATTERN);

/** An opaque bounded token as {@link validAcpToken} accepts it. */
export function acpTokenSchema(maxLength = 256) {
  return z.string().refine((value) => validAcpToken(value, maxLength), "Invalid identifier.");
}

/** An absolute directory on the Worker host. */
export const acpDirectorySchema = z
  .string()
  .refine(validChatWorkerDirectory, "Expected an absolute directory on the Worker.");

// ---------------------------------------------------------------------------------------------
// Session binding and status
// ---------------------------------------------------------------------------------------------

/** Launch profile of an agent ([Gateway mode](docs/deprecated/ACP/Agents.md#gateway-mode)). */
export const ACP_PROFILES = ["native", "gateway"] as const;
export const acpProfileSchema = z.enum(ACP_PROFILES);
export type AcpProfile = z.infer<typeof acpProfileSchema>;

/**
 * Where an ACP session's agent process runs: on the Worker host (path-policy confinement, never a
 * sandbox) or inside a Docker Sandbox on that Worker. Chosen per session in the picker and signed
 * into the binding; absent on stored pre-sandbox sessions means host.
 */
export const ACP_BACKENDS = ["host", "sandbox"] as const;
export const acpBackendSchema = z.enum(ACP_BACKENDS);
export type AcpBackend = z.infer<typeof acpBackendSchema>;

/** Fixed sandbox failure reasons an agent report may carry; never free text (paths leak). */
export { sandboxReasonSchema };
export type AcpSandboxReason = z.infer<typeof sandboxReasonSchema>;

/** `acp_sessions.status`; mapped to the UI `RunState` once at the data boundary. */
export const ACP_SESSION_STATUSES = [
  "starting",
  "idle",
  "running",
  "awaiting",
  "failed",
  "ended",
] as const;
export const acpSessionStatusSchema = z.enum(ACP_SESSION_STATUSES);
export type AcpSessionStatus = z.infer<typeof acpSessionStatusSchema>;

/** Statuses during which a prompt is admitted or in flight; a second prompt is rejected. */
export const ACP_BUSY_STATUSES: readonly AcpSessionStatus[] = ["starting", "running", "awaiting"];

/** ACP v1 `StopReason`. */
export const ACP_STOP_REASONS = [
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
] as const;
export const acpStopReasonSchema = z.enum(ACP_STOP_REASONS);
export type AcpStopReason = z.infer<typeof acpStopReasonSchema>;

/** How much history the agent gave back when the Worker set the session up. */
export const ACP_HISTORY_KINDS = ["full", "resumed", "none"] as const;
export const acpHistorySchema = z.enum(ACP_HISTORY_KINDS);
export type AcpHistory = z.infer<typeof acpHistorySchema>;

// ---------------------------------------------------------------------------------------------
// Agent-advertised surface (config, modes, commands, usage) in Radium's normalized shape
// ---------------------------------------------------------------------------------------------

/** One choice of a select config option; `group` names the ACP option group, when grouped. */
export const acpConfigChoiceSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
  group: z.string().optional(),
});

/** An agent config option (`model`, `thought_level`, `mode`, or agent-specific categories). */
export const acpConfigOptionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("select"),
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
    category: z.string().optional(),
    currentValue: z.string(),
    choices: z.array(acpConfigChoiceSchema),
  }),
  z.object({
    type: z.literal("boolean"),
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
    category: z.string().optional(),
    currentValue: z.boolean(),
  }),
]);
export type AcpConfigOption = z.infer<typeof acpConfigOptionSchema>;

/** Session modes (`modes` in `session/new`, `current_mode_update`). */
export const acpModesSchema = z.object({
  currentModeId: z.string(),
  available: z.array(
    z.object({ id: z.string(), name: z.string(), description: z.string().optional() }),
  ),
});

/** Complete config state; a config response or update replaces it whole. */
export const acpConfigSchema = z.object({
  options: z.array(acpConfigOptionSchema),
  modes: acpModesSchema.optional(),
});
export type AcpConfig = z.infer<typeof acpConfigSchema>;

/** One `available_commands_update` entry; `hint` is the unstructured input hint. */
export const acpCommandInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  hint: z.string().optional(),
});
export type AcpCommandInfo = z.infer<typeof acpCommandInfoSchema>;

/** An amount in the agent's own currency, never converted. */
export const acpCostSchema = z.object({
  amount: z.number().finite(),
  currency: z.string().max(16),
});

/** Latest `usage_update`: context tokens used/size and optional cumulative cost. */
export const acpUsageSchema = z.object({
  used: z.number().finite().nonnegative(),
  size: z.number().finite().nonnegative(),
  cost: acpCostSchema.optional(),
});
export type AcpUsage = z.infer<typeof acpUsageSchema>;

const tokenCount = z.number().finite().nonnegative();

/**
 * Token breakdown of the latest `session/prompt` response (unstable ACP `PromptResponse.usage`).
 * Agents disagree on whether it covers the turn or the whole session (agent-client-protocol#1860).
 * Usage records read it as the turn's usage, which is what `PromptResponse` documents and the Claude
 * and Codex bridges send; the session row keeps only the latest value for the context meter.
 */
export const acpTurnUsageSchema = z.object({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  totalTokens: tokenCount,
  thoughtTokens: tokenCount.optional(),
  cachedReadTokens: tokenCount.optional(),
  cachedWriteTokens: tokenCount.optional(),
});
export type AcpTurnUsage = z.infer<typeof acpTurnUsageSchema>;

/** The agent's model choice for one turn, as advertised (`selectedAcpModel`). */
export const acpTurnModelSchema = z.object({
  id: z.string().max(200),
  name: z.string().max(200),
  description: z.string().max(500).optional(),
});
export type AcpTurnModel = z.infer<typeof acpTurnModelSchema>;

/**
 * Usage facts of one finished prompt turn, sent once with the turn-end patch. The Worker owns
 * every field: `command` is the claimed prompt (idempotency key across retried patches), `model`
 * the choice at turn start, and `cost` the turn's share of the agent's cumulative `usage_update`
 * cost, present only when both ends of the turn are known in one currency. The server only prices it.
 */
export const acpTurnReportSchema = z.object({
  command: z.string().min(1).max(64),
  startedAt: z.number().int().nonnegative(),
  model: acpTurnModelSchema.optional(),
  cost: acpCostSchema.optional(),
});
export type AcpTurnReport = z.infer<typeof acpTurnReportSchema>;

/** Choices made before the ACP session exists, applied by the Worker right after `session/new`. */
export const acpDraftConfigSchema = z.object({
  config: z.array(z.object({ configId: z.string(), value: z.union([z.string(), z.boolean()]) })),
  modeId: z.string().optional(),
});
export type AcpDraftConfig = z.infer<typeof acpDraftConfigSchema>;

// ---------------------------------------------------------------------------------------------
// Agent catalog (`worker_agents`)
// ---------------------------------------------------------------------------------------------

/** Capability summary from `initialize`; absent ACP capabilities are `false`. */
export const acpAgentCapabilitiesSchema = z.object({
  loadSession: z.boolean(),
  list: z.boolean(),
  resume: z.boolean(),
  close: z.boolean(),
  delete: z.boolean(),
  fork: z.boolean(),
  logout: z.boolean(),
  image: z.boolean(),
  audio: z.boolean(),
  embeddedContext: z.boolean(),
  mcpHttp: z.boolean(),
  mcpSse: z.boolean(),
});
export type AcpAgentCapabilities = z.infer<typeof acpAgentCapabilitiesSchema>;

/** Advertised `authMethods`; terminal methods run only through the agent's own CLI. */
export const acpAuthMethodSchema = z.object({
  id: z.string().max(256),
  name: z.string().max(256),
  type: z.enum(["agent", "terminal"]),
  description: z.string().max(1024).optional(),
});
export type AcpAuthMethod = z.infer<typeof acpAuthMethodSchema>;

/** Agent availability on one Worker. */
export const ACP_AGENT_STATUSES = ["ready", "needs_auth", "unavailable", "failed"] as const;
export const acpAgentStatusSchema = z.enum(ACP_AGENT_STATUSES);
export type AcpAgentStatus = z.infer<typeof acpAgentStatusSchema>;

/**
 * One configurable provider from `providers/list`, non-secret fields only (headers are never
 * returned by agents). Present on a report only when the agent advertised the providers
 * capability and the Worker listed its providers at probe time.
 */
export const acpProviderReportSchema = z.object({
  providerId: z.string().min(1).max(128),
  supported: z.array(z.string().min(1).max(128)).max(16),
  required: z.boolean(),
});
export type AcpProviderReport = z.infer<typeof acpProviderReportSchema>;

/** Last config/commands seen from `session/new` on one Worker, for drafts. */
export const acpAgentDefaultsSchema = z.object({
  config: acpConfigSchema.optional(),
  commands: z.array(acpCommandInfoSchema).optional(),
});
export type AcpAgentDefaults = z.infer<typeof acpAgentDefaultsSchema>;

export const ACP_AGENT_SOURCES = ["registry", "custom"] as const;
export const acpAgentSourceSchema = z.enum(ACP_AGENT_SOURCES);

/**
 * One agent as the Worker reports it; the Worker owns every field. Free-text failure reasons are
 * not part of the report: they can carry local paths and the server would store them in clear.
 */
export const acpAgentReportSchema = z.object({
  agentId: acpAgentIdSchema,
  name: z.string().max(200),
  version: z.string().max(200),
  icon: z.string().max(8192).optional(),
  source: acpAgentSourceSchema,
  status: acpAgentStatusSchema,
  capabilities: acpAgentCapabilitiesSchema,
  authMethods: z.array(acpAuthMethodSchema).max(32),
  /**
   * Providers the agent offered at probe time (`agentCapabilities.providers` plus
   * `providers/list`). Absent means the agent does not advertise provider configuration, so
   * its Gateway profile is the environment-template form only.
   */
  providers: z.array(acpProviderReportSchema).max(32).optional(),
  defaults: acpAgentDefaultsSchema.optional(),
  /**
   * Sandbox-backend availability on this Worker, present only when the definition declares a
   * sandbox backend. Independent of `status` (the host probe): a host binary can be missing
   * while the sandbox works, and vice versa. `reason` is the fixed code when unavailable.
   */
  sandbox: z.object({ available: z.boolean(), reason: sandboxReasonSchema.optional() }).optional(),
});
export type AcpAgentReport = z.infer<typeof acpAgentReportSchema>;

// ---------------------------------------------------------------------------------------------
// Agent definitions (`acp_agents`): owner-managed in Settings → ACP, probed by every Worker
// ---------------------------------------------------------------------------------------------

/** Bounds of one definition; the Worker re-checks them before it spawns anything. */
export const ACP_AGENT_DEFINITIONS_MAX = 64;
const ACP_AGENT_NAME_MAX = 80;
const ACP_AGENT_COMMAND_MAX = 1024;
const ACP_AGENT_ARGS_MAX = 64;
const ACP_AGENT_ARG_MAX = 4096;
const ACP_AGENT_ENV_MAX = 32;
const ACP_AGENT_ENV_VALUE_MAX = 4096;

const envEntrySchema = z.object({ name: z.string().max(256), value: z.string().max(8192) });

const ACP_SANDBOX_KIT_MAX = 256;
const ACP_SANDBOX_HOSTS_MAX = 32;
const ACP_SANDBOX_HOST_MAX = 253;

/**
 * The Docker Sandboxes backend of one definition, declared beside (never instead of) the host
 * launch line: `kit` is a built-in agent name or kit/image reference as `sbx create` accepts,
 * `command`/`args` resolve inside the sandbox image, and `network` lists bare hostnames the
 * sandbox may reach (deny by default). `credentialBinding` names an sbx secret the host-side
 * proxy may inject for `host` egress; without a verified binding a Gateway-profile sandbox
 * session fails explicitly instead of receiving the Gateway key.
 */
export const acpSandboxSchema = z.object({
  kit: z.string().max(ACP_SANDBOX_KIT_MAX + 1),
  command: z.string().max(ACP_AGENT_COMMAND_MAX + 1),
  args: z.array(z.string().max(ACP_AGENT_ARG_MAX + 1)).max(ACP_AGENT_ARGS_MAX + 1),
  network: z.array(z.string().max(ACP_SANDBOX_HOST_MAX + 1)).max(ACP_SANDBOX_HOSTS_MAX + 1),
  credentialBinding: z
    .object({ secret: z.string().max(128), host: z.string().max(ACP_SANDBOX_HOST_MAX + 1) })
    .optional(),
});
export type AcpSandbox = z.infer<typeof acpSandboxSchema>;

/** Bare hostnames a sandbox network rule may name (optional `*.` prefix, optional `:port`). */
export function validAcpSandboxHost(value: string): boolean {
  return /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/i.test(
    value,
  );
}

/**
 * How a Worker launches one agent. `command` is resolved on the Worker's `PATH` unless it is a
 * path; a Worker that cannot find it reports the agent `unavailable`. `env` holds non-secret
 * launch settings (agents keep their own credentials); `version` pins a registry release.
 * Structural bounds only; {@link acpAgentDefinitionError} is the full policy.
 */
export const acpAgentDefinitionSchema = z.object({
  agentId: z.string().max(64),
  name: z.string().max(256),
  command: z.string().max(ACP_AGENT_COMMAND_MAX + 64),
  args: z.array(z.string().max(ACP_AGENT_ARG_MAX + 1)).max(ACP_AGENT_ARGS_MAX + 1),
  env: z.array(envEntrySchema).max(ACP_AGENT_ENV_MAX + 1),
  gateway: z
    .object({ enabled: z.boolean(), env: z.array(envEntrySchema).max(ACP_AGENT_ENV_MAX + 1) })
    .optional(),
  sandbox: acpSandboxSchema.optional(),
  enabled: z.boolean(),
  source: acpAgentSourceSchema,
  icon: z.string().max(65_536).optional(),
  version: z.string().max(200).optional(),
});
export type AcpAgentDefinition = z.infer<typeof acpAgentDefinitionSchema>;

/**
 * The owner's executable authorization of a definition: an identity signature over
 * `acpAgentDefinitionStatement({workspaceId, issuedAt, definition})`. Paired Workers refuse a
 * definition without a valid one, and a later `issuedAt` than any they saw.
 */
export const acpAgentAuthorizationSchema = z.object({
  issuedAt: z.number().int().positive(),
  signerKeyId: keyIdSchema,
  signature: z.string(),
});
export const acpAgentAuthorizationInputSchema = acpAgentAuthorizationSchema.extend({
  signature: bytesField(SIGNATURE_BYTES),
});
export type AcpAgentAuthorization = z.infer<typeof acpAgentAuthorizationSchema>;

/** A stored definition as Workers and the owner read it. */
export const acpAgentDefinitionWireSchema = acpAgentDefinitionSchema.extend({
  authorization: acpAgentAuthorizationSchema,
});
export type AcpAgentDefinitionWire = z.infer<typeof acpAgentDefinitionWireSchema>;

/**
 * Launch environment keys an agent definition may not set: they redirect executable lookup,
 * loaders, proxies or TLS trust, or reach Radium's own credentials.
 */
export function forbiddenAgentEnv(key: string): boolean {
  return (
    /^(PATH|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|.*_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|BUN_.*)$/i.test(
      key,
    ) || /^RADIUM_/i.test(key)
  );
}

/** Placeholders a Gateway environment value may contain (`contracts/acp/gateway`). */
export const ACP_GATEWAY_PLACEHOLDERS = [
  "gateway.url",
  "gateway.key",
  "gateway.models",
  "gateway.model",
] as const;

/** Validate a definition for the server and the Worker alike. Returns an error message, or `null`. */
export function acpAgentDefinitionError(definition: AcpAgentDefinition): string | null {
  const noNul = (value: string) => !value.includes("\0");
  if (!validAcpAgentId(definition.agentId))
    return "Agent IDs use lowercase letters, digits, '.', '_' and '-' (at most 64).";
  const name = definition.name.trim();
  if (!name || name.length > ACP_AGENT_NAME_MAX || !noNul(name))
    return `Names need 1 to ${ACP_AGENT_NAME_MAX} characters.`;
  const command = definition.command.trim();
  if (!command || command.length > ACP_AGENT_COMMAND_MAX || !noNul(command))
    return "The command is required.";
  if (
    definition.args.length > ACP_AGENT_ARGS_MAX ||
    definition.args.some((arg) => arg.length > ACP_AGENT_ARG_MAX || !noNul(arg))
  )
    return `At most ${ACP_AGENT_ARGS_MAX} arguments, each under ${ACP_AGENT_ARG_MAX} characters.`;
  for (const [env, gateway] of [
    [definition.env, false],
    [definition.gateway?.env ?? [], true],
  ] as const) {
    if (env.length > ACP_AGENT_ENV_MAX)
      return `At most ${ACP_AGENT_ENV_MAX} environment variables.`;
    const seen = new Set<string>();
    for (const { name: key, value } of env) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(key) || seen.has(key))
        return `Invalid or repeated environment variable: ${key || "(empty)"}.`;
      if (forbiddenAgentEnv(key)) return `${key} cannot be set for an agent.`;
      if (value.length > ACP_AGENT_ENV_VALUE_MAX || !noNul(value))
        return `The value of ${key} is too long.`;
      if (gateway) {
        for (const match of value.matchAll(/\{\{([^{}]*)\}\}/g)) {
          if (!(ACP_GATEWAY_PLACEHOLDERS as readonly string[]).includes(match[1]!))
            return `Unknown placeholder ${match[0]} in ${key}.`;
        }
      }
      seen.add(key);
    }
  }
  // An enabled Gateway profile with no env rows is the provider-redirect form: it is offered
  // only on Workers whose agent advertises a Gateway-served provider protocol.
  if (definition.sandbox) return sandboxDefinitionError(definition.sandbox, noNul);
  return null;
}

/** Validate the optional sandbox block with the same bounds/style as the host launch line. */
function sandboxDefinitionError(
  sandbox: AcpSandbox,
  noNul: (value: string) => boolean,
): string | null {
  const kit = sandbox.kit.trim();
  if (!kit || kit.length > ACP_SANDBOX_KIT_MAX || !noNul(kit) || /\s/.test(kit))
    return "The sandbox kit reference is required.";
  const command = sandbox.command.trim();
  if (!command || command.length > ACP_AGENT_COMMAND_MAX || !noNul(command))
    return "The in-sandbox command is required.";
  if (
    sandbox.args.length > ACP_AGENT_ARGS_MAX ||
    sandbox.args.some((arg) => arg.length > ACP_AGENT_ARG_MAX || !noNul(arg))
  )
    return `At most ${ACP_AGENT_ARGS_MAX} arguments, each under ${ACP_AGENT_ARG_MAX} characters.`;
  if (
    sandbox.network.length > ACP_SANDBOX_HOSTS_MAX ||
    sandbox.network.some((host) => !validAcpSandboxHost(host))
  )
    return "Sandbox network hosts must be bare hostnames.";
  const binding = sandbox.credentialBinding;
  if (
    binding &&
    (!/^[a-z][a-z0-9_-]{0,127}$/i.test(binding.secret) || !validAcpSandboxHost(binding.host))
  )
    return "The sandbox credential binding needs a secret name and a bare hostname.";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Commands: browser → Worker, sealed to the Worker and signed by the issuer
// ---------------------------------------------------------------------------------------------

/** Prompt content Radium sends; attachments (images, embedded files) are a later slice. */
export const acpPromptBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("resource_link"),
    uri: z.string(),
    name: z.string(),
    mimeType: z.string().optional(),
  }),
]);
export type AcpPromptBlock = z.infer<typeof acpPromptBlockSchema>;

const deletedSessionTarget = {
  agentId: z.string(),
  profile: acpProfileSchema,
  backend: acpBackendSchema.optional(),
  sessionId: z.string(),
  cwd: z.string(),
};

/**
 * Command payloads by kind, as sealed inside a signed command. Session-level kinds act on the
 * command's chat; agent-level kinds (`sync_sessions`, `authenticate`, `logout`) and post-deletion
 * kinds (`close`, `delete`) carry their own target because no chat applies.
 */
export const acpCommandPayloadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prompt"), prompt: z.array(acpPromptBlockSchema) }),
  z.object({ kind: z.literal("cancel") }),
  z.object({
    kind: z.literal("set_config"),
    configId: z.string(),
    value: z.union([z.string(), z.boolean()]),
  }),
  z.object({ kind: z.literal("set_mode"), modeId: z.string() }),
  z.object({
    kind: z.literal("history"),
    epoch: z.number(),
    before: z.number(),
    limit: z.number(),
  }),
  z.object({ kind: z.literal("sync_sessions"), agentId: z.string() }),
  z.object({ kind: z.literal("authenticate"), agentId: z.string(), methodId: z.string() }),
  z.object({ kind: z.literal("logout"), agentId: z.string() }),
  z.object({ kind: z.literal("fork"), targetChat: z.string() }),
  z.object({ kind: z.literal("close"), ...deletedSessionTarget }),
  z.object({ kind: z.literal("delete"), ...deletedSessionTarget }),
]);
export type AcpCommandPayload = z.infer<typeof acpCommandPayloadSchema>;

/** Command kinds as stored on the row, which outlives its erased payload. */
export const ACP_COMMAND_KINDS = [
  "prompt",
  "cancel",
  "set_config",
  "set_mode",
  "history",
  "sync_sessions",
  "authenticate",
  "logout",
  "fork",
  "close",
  "delete",
] as const satisfies readonly AcpCommandPayload["kind"][];
export const acpCommandKindSchema = z.enum(ACP_COMMAND_KINDS);
export type AcpCommandKind = z.infer<typeof acpCommandKindSchema>;

/** Command lifecycle: the sealed payload is erased on claim; finished rows are pruned. */
export const ACP_COMMAND_STATUSES = ["pending", "claimed", "done", "failed"] as const;
export const acpCommandStatusSchema = z.enum(ACP_COMMAND_STATUSES);
export type AcpCommandStatus = z.infer<typeof acpCommandStatusSchema>;

/** Largest sealed command box (a prompt is the biggest payload). */
export const ACP_SEALED_COMMAND_BYTES = ACP_PROMPT_BYTES + 8 * 1024;

/**
 * A browser command. `payload` is a box sealed to the Worker's encryption key (AAD
 * `acp_commands`/chatId or ""/clientId/`payload`, `content` padding) holding the UTF-8 JSON
 * `{ v: 1, issuedAt, command: AcpCommandPayload }`; `signature` is the issuer's identity signature
 * over `acpCommandStatement`. The server checks only the signer; the Worker decides.
 */
export const acpSignedCommandSchema = z.object({
  clientId: acpTokenSchema(128),
  payload: z.string(),
  signature: z.string(),
  signerKeyId: keyIdSchema,
});
export type AcpSignedCommand = z.infer<typeof acpSignedCommandSchema>;

/** {@link acpSignedCommandSchema} as procedures parse it. */
export const acpSignedCommandInputSchema = acpSignedCommandSchema.extend({
  payload: boxField(ACP_SEALED_COMMAND_BYTES).refine(
    (bytes) => bytes.byteLength > CAPSULE_BYTES,
    "Sealed command too short.",
  ),
  signature: bytesField(SIGNATURE_BYTES),
});
export type AcpSignedCommandInput = z.output<typeof acpSignedCommandInputSchema>;

/**
 * Fixed codes a Worker may report in `error` fields instead of free text, so no plaintext reason
 * reaches the server.
 */
export const ACP_WORKER_ERROR_CODES = [
  "ACP_UNSIGNED",
  "ACP_FORBIDDEN",
  "ACP_FAILED",
  "ACP_EXPIRED",
  "ACP_SESSION_DELETED",
  "ACP_SANDBOX_UNAVAILABLE",
] as const;
export const acpWorkerErrorCodeSchema = z.enum(ACP_WORKER_ERROR_CODES);
export type AcpWorkerErrorCode = z.infer<typeof acpWorkerErrorCodeSchema>;

/** Fixed code only the server writes: a user cancelled a prompt before its Worker claimed it. */
export const ACP_CANCELLED = "ACP_CANCELLED";
export type AcpCommandErrorCode = AcpWorkerErrorCode | typeof ACP_CANCELLED;

// ---------------------------------------------------------------------------------------------
// Bindings and session proofs
// ---------------------------------------------------------------------------------------------

/** Audience of an ACP chat as the creator signed it. */
export const acpChatScopeSchema = z.enum(["personal", "shared", "workspace"]);

/**
 * The creator's signature over `acpBindingStatement` (radium-crypto) for one ACP chat. The other
 * statement inputs are the session (`workspace`, `worker`, `agentId`, `profile`, `cwd`) and the
 * chat (`id`, `e2eeId`, creator). `version` starts at 1 and grows with every scope or member
 * change; Workers refuse lower versions than they have seen.
 */
export const acpSignedBindingSchema = z.object({
  version: z.number().int().positive(),
  scope: acpChatScopeSchema,
  members: z.array(userIdSchema).max(200),
  signerKeyId: keyIdSchema,
  signature: z.string(),
});
export type AcpSignedBinding = z.infer<typeof acpSignedBindingSchema>;
export const acpSignedBindingInputSchema = acpSignedBindingSchema.extend({
  signature: bytesField(SIGNATURE_BYTES),
});

/**
 * Who bound a session id to the chat: the Worker that created the agent session
 * (`workerObjectStatement` over table `acp_sessions`, parent chatId, record sessionId, field
 * `sessionId`, object UTF-8 agentId), or the workspace owner who imported an indexed session
 * (`acpCommandStatement` with kind `import`, clientId sessionId, payload UTF-8 agentId).
 */
export const acpSessionProofSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("worker"), signature: z.string() }),
  z.object({ kind: z.literal("import"), signerKeyId: z.string(), signature: z.string() }),
]);
export type AcpSessionProof = z.infer<typeof acpSessionProofSchema>;

/** An owner's import proof as `publishBinding` and `openSession` take it. */
export const acpImportProofInputSchema = z.object({
  signerKeyId: keyIdSchema,
  signature: bytesField(SIGNATURE_BYTES),
});

/** E2EE facts a Worker verifies before acting on a chat. */
export const acpChatE2eeSchema = z.object({
  e2eeId: z.string(),
  keyEpoch: z.number(),
  rekey: z.boolean(),
  creatorUserId: z.string(),
  binding: acpSignedBindingSchema.nullable(),
  sessionProof: acpSessionProofSchema.nullable(),
});
export type AcpChatE2ee = z.infer<typeof acpChatE2eeSchema>;

/**
 * Binding snapshot stored with a `close`/`delete` command, which outlives its chat: the Worker
 * authorizes the issuer against it and the session proof exactly as for a live chat.
 */
export const acpDeletedTargetSchema = z.object({
  chat: z.string(),
  e2eeId: z.string(),
  creatorUserId: z.string(),
  agentId: z.string(),
  profile: acpProfileSchema,
  backend: acpBackendSchema.optional(),
  cwd: z.string(),
  sessionId: z.string(),
  binding: acpSignedBindingSchema,
  sessionProof: acpSessionProofSchema,
});
export type AcpDeletedTarget = z.infer<typeof acpDeletedTargetSchema>;

// ---------------------------------------------------------------------------------------------
// Agent session index (`acp_agent_sessions`)
// ---------------------------------------------------------------------------------------------

/** Largest sealed title or error box (`short` padding of at most 500 characters). */
export const ACP_SEALED_SHORT_BYTES = 4 * 1024;

/** A box sealed to a numbered chat key (or owner key) epoch. */
export const acpSealedBoxSchema = z.object({ epoch: z.number().int().positive(), box: z.string() });
export type AcpSealedBox = z.infer<typeof acpSealedBoxSchema>;
export function acpSealedBoxInputSchema(maxBytes: number) {
  return z.object({ epoch: z.number().int().positive(), box: boxField(maxBytes) });
}

/**
 * Small agent-owned metadata index, never conversation content. The Worker seals each title to the
 * workspace owner key (AAD `acp_agent_sessions`/workerId/`${agentId}:${sessionId}`/`title`) and
 * diffs on `titleTag`, a keyed tag only that Worker can compute.
 */
export const acpAgentSessionEntrySchema = z.object({
  sessionId: acpTokenSchema(),
  cwd: acpDirectorySchema,
  sealedTitle: acpSealedBoxSchema.optional(),
  titleTag: z.string().max(64).optional(),
  updatedAt: z.number().finite(),
});
export type AcpAgentSessionEntry = z.infer<typeof acpAgentSessionEntrySchema>;
export const acpAgentSessionEntryInputSchema = acpAgentSessionEntrySchema.extend({
  sealedTitle: acpSealedBoxInputSchema(ACP_SEALED_SHORT_BYTES).optional(),
});

// ---------------------------------------------------------------------------------------------
// Interactions: agent requests answered in Chatroom
// ---------------------------------------------------------------------------------------------

/** ACP `PermissionOptionKind`. */
export const acpPermissionOptionKindSchema = z.enum([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);

/** A choice of an elicitation enum field (`enum`, or titled `oneOf`/`anyOf` `const` values). */
const acpElicitationChoiceSchema = z.object({ value: z.string(), title: z.string().optional() });

/**
 * One elicitation form field, normalized by the Worker from the agent's restricted JSON Schema.
 * Fields are a list because agent property names need not be identifiers.
 */
export const acpElicitationFieldSchema = z.union([
  z.object({
    name: z.string(),
    type: z.literal("string"),
    title: z.string().optional(),
    description: z.string().optional(),
    format: z.string().optional(),
    choices: z.array(acpElicitationChoiceSchema).optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
    default: z.string().optional(),
  }),
  z.object({
    name: z.string(),
    type: z.enum(["number", "integer"]),
    title: z.string().optional(),
    description: z.string().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    default: z.number().optional(),
  }),
  z.object({
    name: z.string(),
    type: z.literal("boolean"),
    title: z.string().optional(),
    description: z.string().optional(),
    default: z.boolean().optional(),
  }),
  z.object({
    name: z.string(),
    type: z.literal("array"),
    title: z.string().optional(),
    description: z.string().optional(),
    choices: z.array(acpElicitationChoiceSchema),
    minItems: z.number().optional(),
    maxItems: z.number().optional(),
    default: z.array(z.string()).optional(),
  }),
]);
export type AcpElicitationField = z.infer<typeof acpElicitationFieldSchema>;

/**
 * A blocking agent request as shown to users, sealed by the Worker. `content` is the JSON of the
 * tool's bounded normalized content (`AcpToolContent[]`).
 */
export const acpInteractionRequestSchema = z.union([
  z.object({
    kind: z.literal("permission"),
    toolCallId: z.string(),
    title: z.string().optional(),
    toolKind: z.string().optional(),
    locations: z.array(z.object({ path: z.string(), line: z.number().optional() })).optional(),
    content: z.string().optional(),
    options: z.array(
      z.object({ optionId: z.string(), name: z.string(), kind: acpPermissionOptionKindSchema }),
    ),
  }),
  z.object({
    kind: z.literal("elicitation"),
    mode: z.literal("form"),
    message: z.string(),
    toolCallId: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    fields: z.array(acpElicitationFieldSchema),
    required: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("elicitation"),
    mode: z.literal("url"),
    message: z.string(),
    toolCallId: z.string().optional(),
    elicitationId: z.string(),
    url: z.string(),
  }),
]);
export type AcpInteractionRequest = z.infer<typeof acpInteractionRequestSchema>;

/** An accepted form value: ACP allows strings, numbers, booleans and lists of strings. */
export const acpElicitationValueSchema = z.object({
  name: z.string(),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
});
export type AcpElicitationValue = z.infer<typeof acpElicitationValueSchema>;

/** A user's decision on an interaction, as sealed to the Worker. */
export const acpInteractionAnswerSchema = z.union([
  z.object({ kind: z.literal("permission"), optionId: z.string() }),
  z.object({
    kind: z.literal("elicitation"),
    action: z.literal("accept"),
    content: z.array(acpElicitationValueSchema),
  }),
  z.object({ kind: z.literal("elicitation"), action: z.literal("decline") }),
  z.object({ kind: z.literal("elicitation"), action: z.literal("cancel") }),
]);
export type AcpInteractionAnswer = z.infer<typeof acpInteractionAnswerSchema>;

export const ACP_INTERACTION_KINDS = ["permission", "elicitation"] as const;
export const acpInteractionKindSchema = z.enum(ACP_INTERACTION_KINDS);

/** `pending` → `answered` (durable decision) → `resolved` once the Worker relayed it. */
export const ACP_INTERACTION_STATUSES = ["pending", "answered", "resolved", "cancelled"] as const;
export const acpInteractionStatusSchema = z.enum(ACP_INTERACTION_STATUSES);

/** Largest sealed interaction request or answer box. */
export const ACP_SEALED_INTERACTION_BYTES = ACP_INTERACTION_REQUEST_BYTES + 8 * 1024;

/**
 * An interaction request sealed by the Worker to chat key `epoch` (AAD `acp_interactions`/e2eeId/
 * requestKey/`request`) with its signature over `workerObjectStatement` of the same location.
 */
export const acpSealedRequestSchema = z.object({
  epoch: z.number().int().positive(),
  box: z.string(),
  signature: z.string(),
});
export const acpSealedRequestInputSchema = z.object({
  kind: acpInteractionKindSchema,
  epoch: z.number().int().positive(),
  box: boxField(ACP_SEALED_INTERACTION_BYTES).refine(
    (bytes) => bytes.byteLength > CAPSULE_BYTES,
    "Sealed request too short.",
  ),
  signature: bytesField(SIGNATURE_BYTES),
});

/**
 * An answer sealed to the Worker (AAD `acp_interactions`/chatId/requestKey/`answer`) and signed by
 * the answering user over `acpAnswerStatement`. Only the Worker can validate it.
 */
export const acpSealedAnswerSchema = z.object({
  answer: z.string(),
  signature: z.string(),
  signerKeyId: keyIdSchema,
});
export const acpSealedAnswerInputSchema = acpSealedAnswerSchema.extend({
  answer: boxField(ACP_SEALED_INTERACTION_BYTES).refine(
    (bytes) => bytes.byteLength > CAPSULE_BYTES,
    "Sealed answer too short.",
  ),
  signature: bytesField(SIGNATURE_BYTES),
});

/**
 * Check an answer against its request: a permission option the agent offered, or form values for
 * declared fields only, each once, every required field present, and each of its field's type,
 * choices and bounds. Returns an error message, or `null` when valid. The Worker runs it on the
 * opened answer; the browser runs it before sealing.
 */
export function acpAnswerError(
  request: AcpInteractionRequest,
  answer: AcpInteractionAnswer,
): string | null {
  if (request.kind === "permission") {
    if (answer.kind !== "permission") return "This request needs a permission choice.";
    const offered = request.options.some((option) => option.optionId === answer.optionId);
    return offered ? null : "That option was not offered.";
  }

  if (answer.kind !== "elicitation") return "This request needs an answer.";
  if (answer.action !== "accept") return null;
  if (request.mode === "url") {
    return answer.content.length === 0 ? null : "A URL request takes no values.";
  }

  const seen = new Set<string>();
  for (const entry of answer.content) {
    if (seen.has(entry.name)) return `${entry.name} is answered twice.`;
    seen.add(entry.name);

    const field = request.fields.find((candidate) => candidate.name === entry.name);
    if (!field) return `Unknown field ${entry.name}.`;
    const error = elicitationValueError(field, entry.value);
    if (error) return `${entry.name}: ${error}`;
  }
  for (const name of request.required) {
    if (!seen.has(name)) return `Missing answer for ${name}.`;
  }
  return null;
}

function elicitationValueError(
  field: AcpElicitationField,
  value: AcpElicitationValue["value"],
): string | null {
  switch (field.type) {
    case "string": {
      if (typeof value !== "string") return "expected text.";
      if (field.choices && !field.choices.some((choice) => choice.value === value)) {
        return "not one of the choices.";
      }
      if (field.maxLength !== undefined && value.length > field.maxLength) return "too long.";
      if (field.minLength !== undefined && value.length < field.minLength) return "too short.";
      return null;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "expected a number.";
      if (field.type === "integer" && !Number.isInteger(value)) return "expected an integer.";
      if (field.minimum !== undefined && value < field.minimum) return "too small.";
      if (field.maximum !== undefined && value > field.maximum) return "too large.";
      return null;
    }
    case "boolean":
      return typeof value === "boolean" ? null : "expected true or false.";
    case "array": {
      if (!Array.isArray(value)) return "expected a list of choices.";
      if (value.some((entry) => !field.choices.some((choice) => choice.value === entry))) {
        return "not one of the choices.";
      }
      if (field.minItems !== undefined && value.length < field.minItems) {
        return "too few choices.";
      }
      if (field.maxItems !== undefined && value.length > field.maxItems) {
        return "too many choices.";
      }
      return null;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Frames and the normalized timeline
// ---------------------------------------------------------------------------------------------

/** Frame kinds: the snapshot opening an epoch, live ops, or an older page shared by viewers. */
export const ACP_FRAME_KINDS = ["snapshot", "live", "history"] as const;
export const acpFrameKindSchema = z.enum(ACP_FRAME_KINDS);
export type AcpFrameKind = z.infer<typeof acpFrameKindSchema>;

/** Largest sealed frame: an `ACP_FRAME_BYTES` payload after `content` padding and the envelope. */
export const ACP_SEALED_FRAME_BYTES = ACP_FRAME_BYTES + 8 * 1024;

/**
 * One frame as relayed: `payload` is the base64url of the UTF-8 JSON `{seqTo, kind, ops}` sealed
 * under the epoch's capsule (`sealWithCapsule`, AAD `chat_frames`/e2eeId/`${epoch}:${seqFrom}`/
 * `payload`, `content` padding). `seqFrom..seqTo` (inclusive) count the frame's ops.
 */
export const acpFrameSchema = z.object({
  seqFrom: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  seqTo: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  kind: acpFrameKindSchema,
  payload: z.string(),
});
export type AcpFrameWire = z.infer<typeof acpFrameSchema>;
export const acpFrameInputSchema = acpFrameSchema
  .extend({
    payload: z
      .string()
      .min(2)
      .max(Math.ceil((ACP_SEALED_FRAME_BYTES * 4) / 3))
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .refine((frame) => frame.seqTo >= frame.seqFrom, "seqTo before seqFrom");

/**
 * An epoch's frame capsule: `encodeCapsule` of a capsule to chat key `chatEpoch` (AAD
 * `acp_streams`/e2eeId/String(epoch)/`capsule`) and the Worker's `workerObjectStatement` signature.
 */
export const acpStreamCapsuleSchema = z.object({
  chatEpoch: z.number().int().positive(),
  capsule: z.string(),
  signature: z.string(),
});
export type AcpStreamCapsule = z.infer<typeof acpStreamCapsuleSchema>;
export const acpStreamCapsuleInputSchema = z.object({
  chatEpoch: z.number().int().positive(),
  capsule: bytesField(CAPSULE_BYTES),
  signature: bytesField(SIGNATURE_BYTES),
});

/** Normalized tool content; diffs and text are cut at `ACP_ITEM_CONTENT_BYTES` per item. */
export type AcpToolContent =
  | { type: "text"; text: string }
  | { type: "diff"; path: string; oldText?: string; newText: string }
  | { type: "resource"; uri: string; name?: string; mimeType?: string }
  | { type: "image"; mimeType: string }
  | { type: "terminal"; terminalId: string };

/** Non-text parts of a message item; binary data never leaves the Worker. */
export type AcpMessagePart =
  | { type: "resource_link"; uri: string; name: string; mimeType?: string }
  | { type: "resource"; uri: string; mimeType?: string }
  | { type: "image"; mimeType: string; uri?: string }
  | { type: "audio"; mimeType: string };

/** Fields shared by every timeline item; `order` sorts items and addresses history pages. */
type AcpItemBase = {
  id: string;
  order: number;
  turnId?: string;
  /** The model the item's turn started with; absent on turns replayed without a recorded model. */
  model?: AcpTurnModel;
};

/**
 * One timeline item. Item kinds follow `docs/deprecated/ACP/Transport.md#normalized-timeline`:
 * `tool` ids are `tool:<toolCallId>`, the latest `plan` replaces earlier ones, and `notice`
 * carries ACP notices, compaction progress and turn errors.
 */
export type AcpItem =
  | (AcpItemBase & {
      kind: "user" | "agent" | "thought";
      text: string;
      parts?: AcpMessagePart[];
      messageId?: string;
      /** Whole seconds a live `thought` took; replayed history has none. */
      duration?: number;
    })
  | (AcpItemBase & {
      kind: "tool";
      toolCallId: string;
      title: string;
      toolKind?: string;
      status?: "pending" | "in_progress" | "completed" | "failed";
      locations?: { path: string; line?: number }[];
      content?: AcpToolContent[];
      rawInput?: string;
      rawOutput?: string;
      /** Set when content or raw input/output was cut at the per-item cap. */
      truncated?: boolean;
    })
  | (AcpItemBase & {
      kind: "plan";
      entries: {
        content: string;
        status: "pending" | "in_progress" | "completed";
        priority: "high" | "medium" | "low";
      }[];
    })
  | (AcpItemBase & {
      kind: "notice";
      severity: string;
      title: string;
      description?: string;
      compaction?: { id: string; status: string; summary?: string };
    });

/**
 * Item fields an upsert may carry: present = replace, `null` = clear, absent = unchanged.
 * The first upsert of an item carries `kind` and `order`.
 */
export type AcpItemPatch = { id: string } & {
  [Key in Exclude<FieldOf<AcpItem>, "id">]?: FieldValue<AcpItem, Key> | null;
};
type FieldOf<Union> = Union extends unknown ? keyof Union : never;
type FieldValue<Union, Key extends PropertyKey> = Union extends unknown
  ? Key extends keyof Union
    ? Union[Key]
    : never
  : never;

/**
 * Timeline ops, applied in frame sequence order. Text chunks append; everything else is an
 * ID-addressed upsert following the ACP v2 draft semantics.
 */
export type AcpOp =
  | { op: "item.upsert"; item: AcpItemPatch }
  | { op: "text.append"; id: string; text: string }
  | { op: "turn.start"; turnId: string }
  | { op: "turn.end"; turnId: string; stopReason?: AcpStopReason; error?: string }
  | {
      op: "session.patch";
      config?: AcpConfig;
      commands?: AcpCommandInfo[];
      usage?: AcpUsage;
      info?: { title?: string | null; updatedAt?: string | null };
    }
  /**
   * Window marker. In a snapshot: items with `order >= start` follow, `hasMore` tells whether
   * older items exist. In a history frame: the page covers `start <= order < before`.
   */
  | { op: "window"; start: number; before?: number; hasMore: boolean }
  /**
   * One piece of a single op whose JSON exceeds a frame (a tool item with large content). Pieces
   * share `id`, arrive in `index` order across consecutive frames, and concatenating `data` for
   * `0..total-1` yields the op's JSON; clients apply it only once every piece arrived.
   */
  | { op: "fragment"; id: string; index: number; total: number; data: string };

/** Plaintext stand-in for a sealed session error, safe for notifications and Home. */
export const ACP_SEALED_ERROR_TEXT = "The agent reported an error";
