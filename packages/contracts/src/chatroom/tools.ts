import { z } from "zod";

import type { DashboardPrompt } from "./dashboards";

/**
 * Chatroom tools: the contract for built-in tool sets, MCP (Model Context Protocol) servers,
 * tool selections and Code Mode, shared by the server and the web client. Pure data and schemas:
 * no DB, React or runtime bindings.
 */

/** Transports an MCP server connection can use. Only Streamable HTTP is wired up. */
export const MCP_TRANSPORTS = ["http"] as const;
export type McpTransportType = (typeof MCP_TRANSPORTS)[number];

/**
 * Authentication strategies for an MCP server connection: `none` (public server) and `bearer`
 * (a static token sent as `Authorization: Bearer <token>`, kept in the Secret Store).
 */
export const MCP_AUTH_TYPES = ["none", "bearer"] as const;
export type McpAuthType = (typeof MCP_AUTH_TYPES)[number];

/** UI metadata for each selectable MCP auth strategy. */
export const MCP_AUTH_TYPE_OPTIONS = [
  {
    value: "none",
    label: "None",
    description: "Public server. No credentials are sent.",
    requiresSecret: false,
  },
  {
    value: "bearer",
    label: "Bearer token",
    description: "A static token sent as an Authorization header. Stored in Secret Store.",
    requiresSecret: true,
  },
] as const satisfies readonly {
  value: McpAuthType;
  label: string;
  description: string;
  requiresSecret: boolean;
}[];

/** The preview key for an MCP bearer token. */
export const MCP_BEARER_SECRET_KEY = "token";

/** The preview key for the Exa API key. */
export const EXA_API_KEY_PREVIEW_KEY = "apiKey";

/** Identifies the Exa credential provider, separate from the Web Search tool set id. */
export const EXA_TOOL_CREDENTIAL_PROVIDER = "exa" as const;

/** A built-in tool set bundled with the app, as opposed to a user-attached MCP server. */
export type BuiltinToolSet = {
  /** Persisted inside tool selections: never rename or reuse an id once shipped. */
  id: string;
  name: string;
  description: string;
  /** Whether the set contributes executable tools; `false` entries are selectable placeholders. */
  available: boolean;
  /**
   * On unless a selection switched it off. Stored selections record these as opt-outs
   * (`disabledBuiltinToolSets`), so a default-on set added later is on for older selections.
   */
  defaultEnabled?: boolean;
};

export const BUILTIN_TOOL_SETS = [
  {
    id: "question",
    name: "Questions",
    description: "Let the model ask you clarifying questions and wait for your answers.",
    available: true,
    defaultEnabled: true,
  },
  {
    id: "todo_write",
    name: "Todo list",
    description: "Let the model keep its plan as a todo list above the prompt.",
    available: true,
    defaultEnabled: true,
  },
  {
    id: "web_search",
    name: "Web Search",
    description: "Let the model search the web for up-to-date information (powered by Exa).",
    available: true,
  },
  {
    // Shipped as the "Code Interpreter" placeholder; the id stays as the persisted contract.
    id: "code_interpreter",
    name: "Code Mode",
    description:
      "Let the model run JavaScript that calls your tools and MCP servers in one step. When off, MCP servers in Code Mode become direct tool calls.",
    available: true,
    defaultEnabled: true,
  },
  {
    id: "radium",
    name: "Radium",
    description:
      "Use workspace Decisions and Embeddings models through virtual commands and Code Mode.",
    available: true,
    defaultEnabled: true,
  },
  {
    id: "dashboards",
    name: "Dashboards",
    description:
      "Draft dashboards you can save, with or without live MCP data, and edit saved ones with your permission.",
    available: true,
  },
  {
    id: "skills",
    name: "Skills",
    description: "Let the model load instructions and resources from available skills.",
    available: true,
    defaultEnabled: true,
  },
  {
    id: "image_generation",
    name: "Image Generation",
    description: "Generate images from natural-language prompts.",
    available: false,
  },
] as const satisfies readonly BuiltinToolSet[];

export type BuiltinToolSetId = (typeof BUILTIN_TOOL_SETS)[number]["id"];

export const WEB_SEARCH_TOOL_ID = "web_search" satisfies BuiltinToolSetId;
export const QUESTION_TOOL_ID = "question" satisfies BuiltinToolSetId;
export const TODO_TOOL_ID = "todo_write" satisfies BuiltinToolSetId;
/** The Code Mode tool set, which contributes the `execute` tool. */
export const CODE_MODE_TOOL_SET_ID = "code_interpreter" satisfies BuiltinToolSetId;
export const SKILLS_TOOL_SET_ID = "skills" satisfies BuiltinToolSetId;
export const RADIUM_TOOL_SET_ID = "radium" satisfies BuiltinToolSetId;
export const DASHBOARDS_TOOL_SET_ID = "dashboards" satisfies BuiltinToolSetId;
/** The virtual command tool the Radium and Dashboards sets share. */
export const RADIUM_COMMAND_TOOL_ID = "radium_bash";

export function getBuiltinToolSet(id: string): BuiltinToolSet | undefined {
  return BUILTIN_TOOL_SETS.find((toolSet) => toolSet.id === id);
}

const defaultEnabledToolSetIds: readonly string[] = BUILTIN_TOOL_SETS.flatMap(
  (toolSet: BuiltinToolSet) => (toolSet.defaultEnabled ? [toolSet.id] : []),
);

/** Ids of every shipped built-in tool set. */
export const BUILTIN_TOOL_SET_IDS: ReadonlySet<string> = new Set(
  BUILTIN_TOOL_SETS.map((toolSet) => toolSet.id),
);

/**
 * The built-in part of a selection as stored on workspace defaults and chat overrides: opt-in ids
 * for ordinary sets, opt-out ids for default-on sets.
 */
export type StoredBuiltinToolSets = {
  builtinToolSets: readonly string[];
  disabledBuiltinToolSets?: readonly string[];
};

/**
 * The enabled built-in set ids of a stored selection, in registry order. A default-on set is
 * enabled unless switched off; unknown ids are dropped.
 */
export function enabledBuiltinToolSets(stored: StoredBuiltinToolSets): string[] {
  const disabled = stored.disabledBuiltinToolSets ?? [];
  return BUILTIN_TOOL_SETS.flatMap((toolSet: BuiltinToolSet) => {
    const enabled = toolSet.defaultEnabled
      ? !disabled.includes(toolSet.id)
      : stored.builtinToolSets.includes(toolSet.id);
    return enabled ? [toolSet.id] : [];
  });
}

/** The stored form of a complete list of enabled built-in set ids; unknown ids are dropped. */
export function storedBuiltinToolSets(enabled: readonly string[]) {
  return {
    builtinToolSets: BUILTIN_TOOL_SETS.flatMap((toolSet: BuiltinToolSet) =>
      !toolSet.defaultEnabled && enabled.includes(toolSet.id) ? [toolSet.id] : [],
    ),
    disabledBuiltinToolSets: defaultEnabledToolSetIds.filter((id) => !enabled.includes(id)),
  };
}

/**
 * A complete selection as clients send and read it: every enabled built-in set (default-on ones
 * included) and the enabled MCP server ids of the workspace.
 */
export const toolSelectionSchema = z.object({
  builtinToolSets: z.array(z.string().max(64)).max(64),
  mcpServers: z.array(z.string().max(64)).max(200),
});

export type ToolSelection = z.infer<typeof toolSelectionSchema>;

/** `source` tells the UI whether toggling creates a per-chat override or still reflects defaults. */
export const chatToolsSchema = toolSelectionSchema.extend({
  source: z.enum(["chat", "defaults"]),
});

export type ChatTools = z.infer<typeof chatToolsSchema>;

const mcpNameSchema = z.string().trim().min(1, "Server name is required.").max(128);
/** An absolute http(s) URL, normalized. */
const mcpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .pipe(
    z.url({
      protocol: /^https?$/,
      normalize: true,
      error: "MCP server URL must be a valid http or https URL.",
    }),
  );
const mcpSecretSchema = z.string().trim().min(1, "A bearer token is required.").max(16_384);

export const mcpServerCreateSchema = z.object({
  name: mcpNameSchema,
  url: mcpUrlSchema,
  auth: z.enum(MCP_AUTH_TYPES),
  /** Required for `bearer`; write-only. */
  secret: mcpSecretSchema.optional(),
  /** Keep the server's tools inside Code Mode (default) or expose them as direct tool calls. */
  codeMode: z.boolean().default(true),
});

/**
 * Omitted fields are kept. `secret` replaces the stored token when given; switching `auth` away
 * from `bearer` drops it.
 */
export const mcpServerUpdateSchema = z.object({
  server: z.string().min(1).max(64),
  name: mcpNameSchema.optional(),
  url: mcpUrlSchema.optional(),
  auth: z.enum(MCP_AUTH_TYPES).optional(),
  secret: mcpSecretSchema.optional(),
  codeMode: z.boolean().optional(),
});

/**
 * An MCP server as procedures return it. Members get no `url` (it may carry credentials) and no
 * `preview`; both are `null` for them.
 */
export const mcpServerViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  transport: z.enum(MCP_TRANSPORTS),
  auth: z.enum(MCP_AUTH_TYPES),
  codeMode: z.boolean(),
  url: z.string().nullable(),
  /** Masked token preview (`{ token }`); owner only. */
  preview: z.record(z.string(), z.string()).nullable(),
  /** Epoch ms. */
  createdAt: z.number(),
});

export type McpServerView = z.infer<typeof mcpServerViewSchema>;

export const exaApiKeySchema = z.string().trim().min(1, "An Exa API key is required.").max(1024);

/** Sanitise an MCP server name into a safe tool-name prefix (`[a-z0-9_]`). */
export function toolNamePrefix(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "mcp";
}

/** Append a counter when a tool name already exists, including built-in tools. */
export function uniqueToolName(tools: Record<string, unknown>, name: string): string {
  if (!(name in tools)) return name;
  let counter = 2;
  while (`${name}_${counter}` in tools) counter++;
  return `${name}_${counter}`;
}

/* Session tools (question / todo_write) */

/**
 * One question the model asks in a `question` call; the shapes follow OpenCode's
 * `question` tool and ACP plan entries so the web client renders them directly.
 */
export const questionPromptSchema = z.object({
  question: z.string().min(1).describe("Complete question"),
  header: z.string().min(1).describe("Very short label (max 30 chars)"),
  options: z
    .array(
      z.object({
        label: z.string().min(1).describe("Display text (1-5 words, concise)"),
        description: z.string().optional().describe("Explanation of the choice"),
      }),
    )
    .max(10)
    .describe("Available choices"),
  multiple: z.boolean().optional().describe("Allow selecting multiple choices"),
});

/** The `question` tool input: the questions asked in one call. */
export const questionInputSchema = z.object({
  questions: z.array(questionPromptSchema).min(1).max(8).describe("Questions to ask"),
});

export type QuestionPrompt = z.infer<typeof questionPromptSchema>;

/**
 * The browser's answer to a `question` call, one entry per question in call order. An empty
 * entry means the user left that question unanswered. A dismissed prompt is an `output-error`
 * whose text tells the model the user declined to answer.
 */
export type QuestionOutput = { answers: string[][] };

/** Todo statuses; the list renders above the Composer. */
export const TODO_STATUSES = ["pending", "in_progress", "completed"] as const;

export const todoItemSchema = z.object({
  content: z.string().min(1).describe("Brief description of the task"),
  status: z.enum(TODO_STATUSES).describe("pending, in_progress, or completed"),
});

/** The `todo_write` tool input: the complete updated todo list. */
export const todoInputSchema = z.object({
  todos: z.array(todoItemSchema).max(50).describe("The complete updated todo list"),
});

export type TodoItem = z.infer<typeof todoItemSchema>;

/* Code Mode */

/** Name of the model tool that runs a Code Mode program (`{ code: string }`). */
export const CODE_MODE_TOOL_NAME = "execute";

/**
 * Lifecycle of one call a program made into `tools.*`:
 * `running` → (`awaiting` while the user answers an interaction) → `completed` | `error` | `denied`.
 */
export type CodeModeCallStatus = "running" | "awaiting" | "completed" | "error" | "denied";

export const CODE_MODE_INTERACTION_KINDS = ["approval", "question", "dashboard"] as const;

/**
 * What an awaiting call needs from the user: an execution approval, a `question` answer, or
 * permission to touch a saved dashboard.
 */
export type CodeModeInteractionKind = (typeof CODE_MODE_INTERACTION_KINDS)[number];

/** A user prompt an inner call waits on. Unanswered at `expiresAt` (epoch ms) it counts as denied. */
export type CodeModeInteraction = {
  id: string;
  kind: CodeModeInteractionKind;
  expiresAt: number;
  /** For `dashboard` prompts: what is asked, and the one-time key an allowing answer seals to. */
  dashboard?: DashboardPrompt & { publicKey: string };
};

/** How long an inner call waits for the user before it is refused. */
export const CODE_MODE_INTERACTION_TIMEOUT_MS = 180_000;

/**
 * One call a program made, in start order. `tool` is the catalog path without `tools.`: a native
 * tool name or `<mcp namespace>.<tool>`. `error` carries the failure or denial text.
 */
export type CodeModeCall = {
  id: string;
  tool: string;
  status: CodeModeCallStatus;
  input?: unknown;
  error?: string;
  /** Present only while `status` is `awaiting`. */
  interaction?: CodeModeInteraction;
};

/**
 * Output of an `execute` call. Preliminary outputs stream while the program runs with an empty
 * `output`; the last one equals the final output. `error` marks a failed program.
 */
export type CodeModeOutput = {
  output: string;
  calls: CodeModeCall[];
  error?: true;
};

/**
 * The browser's answer to an awaiting inner call: approve or deny (with an optional reason) an
 * approval, or answer or dismiss a `question` (one answer list per question). An approval of a
 * Worker tool call on a paired Worker carries the user's `signature` over the call input. A
 * `dashboard` answer only lets the call continue; the stored permission decides what it may do.
 */
export const codeModeInteractionResponseSchema = z.union([
  z.object({
    kind: z.literal("approval"),
    approved: z.boolean(),
    reason: z.string().max(4096).optional(),
    signature: z
      .object({
        signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
        signerKeyId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        approvedAt: z.number().int().positive(),
      })
      .optional(),
  }),
  z.object({
    kind: z.literal("question"),
    answers: z.array(z.array(z.string().max(16_384)).max(64)).max(64),
  }),
  z.object({ kind: z.literal("question"), dismissed: z.literal(true) }),
  /** `sealed`: the opened dashboard, for the prompt's one-time key; Valkey only relays the box. */
  z.object({
    kind: z.literal("dashboard"),
    allowed: z.literal(true),
    sealed: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .max(256 * 1024),
  }),
  z.object({ kind: z.literal("dashboard"), allowed: z.literal(false) }),
]);

export type CodeModeInteractionResponse = z.infer<typeof codeModeInteractionResponseSchema>;
