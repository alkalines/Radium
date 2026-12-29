import type { AadParts } from "radium-crypto";
import { z } from "zod";

import {
  chatWorkerToolSchema,
  type ChatWorkerTool,
  validChatWorkerDirectory,
  workerDirectorySchema,
  workerExecutionTargetSchema,
  workerSkillScopeSchema,
  workerSkillScopesSchema,
} from "./chat-tools";

/*
 * Worker task contract shared by the server, the Worker and the web (docs/deprecated/E2EE/Data.md "Worker
 * Tasks From The Built-In Tools"). Every task a Worker runs is sealed: the server stores and relays
 * bytes and checks only metadata; the Worker opens the request, verifies the user's signature and
 * derives the operation from the signed input with the schemas below.
 */

/** Short-lived coordination state; durable chat-call receipts are stored separately. */
export const WORKER_TASK_STATUSES = ["sent", "processing", "failed", "success"] as const;
export type WorkerTaskStatus = (typeof WORKER_TASK_STATUSES)[number];

export const WORKER_CHAT_STAGES = ["read", "preview", "apply", "execute"] as const;
export const workerChatStageSchema = z.enum(WORKER_CHAT_STAGES);
export type WorkerChatStage = z.infer<typeof workerChatStageSchema>;

export const workerChatToolSchema = chatWorkerToolSchema;
export type WorkerChatTool = ChatWorkerTool;

/** Terminal records become eligible for deletion five minutes after completion. */
export const WORKER_TASK_RETENTION_MS = 5 * 60_000;

/** Byte length of the X-Wing HPKE encapsulation that opens a sealed task request. */
export const WORKER_TASK_ENCAPSULATED_BYTES = 1120;

/** Bound on a sealed request's JSON before padding; the server refuses larger requests. */
export const WORKER_SEALED_REQUEST_PLAINTEXT_BYTES = 192 * 1024;

/** Stored bound on a sealed request: the padded plaintext (4 KiB pages) plus the AEAD tag. */
export const WORKER_SEALED_REQUEST_BYTES = 200 * 1024;

/** Bound on a result's JSON before padding; a Worker replaces larger results with a fixed failure. */
export const WORKER_SEALED_RESULT_PLAINTEXT_BYTES = 192 * 1024;

/** Stored bound on a sealed result or receipt: padded plaintext, envelope header, receipt capsule. */
export const WORKER_SEALED_RESULT_BYTES = 200 * 1024;

/** Each tool runs only its own stages: Read reads, Edit/Create preview then apply, Bash executes. */
export function workerChatStageMatchesTool(tool: WorkerChatTool, stage: WorkerChatStage): boolean {
  switch (tool) {
    case "read":
      return stage === "read";
    case "edit":
    case "create":
      return stage === "preview" || stage === "apply";
    case "bash":
      return stage === "execute";
  }
}

/** Deterministic task request ID of one chat call stage; the server seals to it before dispatch. */
export async function workerChatTaskRequestId(
  chatId: string,
  toolCallId: string,
  stage: WorkerChatStage,
): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([chatId, toolCallId, stage]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return `chat-${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** AAD of a sealed task request (`request`) or its request-key result (`result`). */
export function workerTaskAad(input: {
  workspaceId: string;
  chatId: string;
  requestId: string;
  field: "request" | "result";
}): AadParts {
  return {
    table: "worker_tasks",
    workspace: input.workspaceId,
    parent: input.chatId,
    record: input.requestId,
    field: input.field,
  };
}

/** AAD of a durable receipt the Worker seals to the chat key (`sealBox`, pad `content`). */
export function workerReceiptAad(input: {
  workspaceId: string;
  chatE2eeId: string;
  toolCallId: string;
  stage: WorkerChatStage;
}): AadParts {
  return {
    table: "worker_chat_calls",
    workspace: input.workspaceId,
    parent: input.chatE2eeId,
    record: `${input.toolCallId}:${input.stage}`,
    field: "result",
  };
}

/**
 * Fixed codes a Worker returns (in the usual `ok:false` result shape) when a sandbox-target call
 * cannot run inside its sandbox. Sandbox-required calls never fall back to host execution; these
 * codes are the only failure vocabulary shared by the server tool layer and the Worker.
 */
export const WORKER_SANDBOX_ERROR_CODES = [
  "SANDBOX_UNAVAILABLE",
  "SANDBOX_CREATE_FAILED",
  "SANDBOX_COMMAND_MISSING",
  "SANDBOX_KIT_UNCONFIGURED",
  "SANDBOX_TARGET_MISMATCH",
] as const;
export const workerSandboxErrorCodeSchema = z.enum(WORKER_SANDBOX_ERROR_CODES);
export type WorkerSandboxErrorCode = (typeof WORKER_SANDBOX_ERROR_CODES)[number];

/** Foreground commands have a deadline shorter than the Chatroom receipt wait. */
export const WORKER_BASH_TIMEOUT_SECONDS = 30;

/** Maximum UTF-8 output size of a Bash result. */
export const WORKER_BASH_OUTPUT_BYTES = 32 * 1024;

/** Maximum UTF-8 output size of a file-tool result. */
export const WORKER_EDIT_OUTPUT_BYTES = 128 * 1024;

/** Maximum encoded size of a file-tool request. */
export const WORKER_EDIT_INPUT_BYTES = 32 * 1024;

/**
 * A Bash request as the Worker runs it after opening a sealed task; `directory` selects the initial
 * working directory, not a sandbox.
 */
export type WorkerBashRequest = {
  directory: string;
  sessionId: string;
  command: string;
  timeoutSeconds: number;
};

/** Validate command content and execution bounds before a request runs. */
export function validWorkerBashRequest(request: WorkerBashRequest): boolean {
  return (
    validChatWorkerDirectory(request.directory) &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(request.sessionId) &&
    request.command.trim().length > 0 &&
    !request.command.includes("\0") &&
    new TextEncoder().encode(request.command).length <= 16 * 1024 &&
    Number.isInteger(request.timeoutSeconds) &&
    request.timeoutSeconds >= 1 &&
    request.timeoutSeconds <= WORKER_BASH_TIMEOUT_SECONDS
  );
}

/** A file-tool request as the Worker runs it; writable requests use a snapshot/preview lifecycle. */
export type WorkerEditRequest = {
  sessionId: string;
  directory?: string;
  writeMode?: "edit" | "create";
  action:
    | { kind: "read"; path: string; startLine?: number; maxLines?: number }
    | { kind: "preview"; patch: string }
    | { kind: "apply"; previewId: string }
    | { kind: "close" };
};

/** Validate a request, including its action-specific bounds and encoded size. */
export function validWorkerEditRequest(request: WorkerEditRequest): boolean {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.sessionId)) return false;
  if (new TextEncoder().encode(JSON.stringify(request)).length > WORKER_EDIT_INPUT_BYTES) {
    return false;
  }
  if (
    request.directory !== undefined &&
    (!request.directory.trim() ||
      request.directory.length > 4096 ||
      request.directory.includes("\0"))
  ) {
    return false;
  }
  switch (request.action.kind) {
    case "read":
      return (
        request.action.path.length > 0 &&
        request.action.path.length <= 4096 &&
        (request.action.startLine === undefined ||
          (Number.isSafeInteger(request.action.startLine) && request.action.startLine > 0)) &&
        (request.action.maxLines === undefined ||
          (Number.isSafeInteger(request.action.maxLines) &&
            request.action.maxLines > 0 &&
            request.action.maxLines <= 5000))
      );
    case "preview":
      return request.action.patch.length > 0;
    case "apply":
      return /^[a-zA-Z0-9_-]{1,128}$/.test(request.action.previewId);
    case "close":
      return true;
  }
}

export const WORKER_INSTRUCTION_BYTES = 32 * 1024;
export const workerInstructionSchema = z.strictObject({
  path: z
    .string()
    .max(4096)
    .regex(/^(?:[^/\\:\0\r\n]+\/)+AGENTS\.md$/)
    .refine((path) => !path.split("/").some((part) => part === "." || part === "..")),
  text: z
    .string()
    .min(1)
    .max(WORKER_INSTRUCTION_BYTES)
    .refine((text) => text.trim().length > 0),
});
export type WorkerInstruction = z.infer<typeof workerInstructionSchema>;
const readInstructions = z
  .array(workerInstructionSchema)
  .max(128)
  .refine((entries) => {
    let bytes = 0;
    for (const entry of entries) {
      bytes += new TextEncoder().encode(entry.text).length;
      if (bytes > WORKER_INSTRUCTION_BYTES) return false;
    }
    return true;
  });

/** Explicit tool output, never operational logging. */
export const workerEditResultSchema = z.union([
  z
    .object({ ok: z.literal(true), output: z.string(), instructions: readInstructions.optional() })
    .refine(
      (result) =>
        !result.instructions ||
        new TextEncoder().encode(JSON.stringify(result)).length <=
          WORKER_SEALED_RESULT_PLAINTEXT_BYTES,
    ),
  z.object({
    ok: z.literal(false),
    code: z.string().regex(/^[A-Z0-9_]{1,80}$/),
    output: z.string().optional(),
  }),
]);
export type WorkerEditResult = z.infer<typeof workerEditResultSchema>;

/** The `apply_patch` Add File envelope a Create call stages; Workers rebuild it from signed input. */
export function workerCreatePatch(path: string, content: string): string {
  const lines = content
    .split("\n")
    .map((line) => `+${line}`)
    .join("\n");
  return `*** Begin Patch\n*** Add File: ${path}\n${lines}\n*** End Patch`;
}

/**
 * Model-facing input schemas of the built-in Worker tools. The chat turn exposes them to the model;
 * Workers parse the signed (or grant-covered) input JSON with the same schemas, so bounds and
 * defaults cannot drift. Unknown keys are stripped and never reach an operation.
 */
export const workerToolInputSchemas = {
  read: z.object({
    path: z.string().min(1).max(4096),
    startLine: z.number().int().positive().optional(),
    maxLines: z.number().int().min(1).max(5000).optional(),
  }),
  edit: z.object({ patch: z.string().min(1).max(30_000) }),
  create: z.object({
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine((path) => !/[\r\n\0]/.test(path), "Path must be one line"),
    content: z
      .string()
      .max(24_000)
      .refine((content) => !content.includes("\0"), "Text only"),
  }),
  bash: z.object({
    command: z
      .string()
      .min(1)
      .max(16 * 1024)
      .refine(
        (value) => value.trim().length > 0 && !value.includes("\0"),
        "Command must be nonempty and contain no NUL",
      ),
    timeout: z
      .number()
      .int()
      .min(1)
      .max(WORKER_BASH_TIMEOUT_SECONDS)
      .default(WORKER_BASH_TIMEOUT_SECONDS),
  }),
};

const signedFields = {
  signature: z.string().min(1).max(128),
  signerKeyId: z.string().min(1).max(128),
};

/**
 * How long after `approvedAt` a Worker accepts an approval; executed approvals are remembered for
 * this long (plus clock skew) only. Approval and execution normally happen within one or two turns.
 */
export const WORKER_APPROVAL_WINDOW_MS = 24 * 60 * 60_000;

/** Tolerated lead of the approving client's clock over the Worker's. */
export const WORKER_APPROVAL_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * How long after `issuedAt` a Worker accepts a standing Read grant (`toolGrantStatement`). The
 * browser re-signs a selection the user approved on this device before it expires; afterwards Read
 * calls are refused until the user re-approves. Grants issued more than
 * {@link WORKER_APPROVAL_CLOCK_SKEW_MS} in the Worker's future are refused, so a forged far-future
 * `issuedAt` cannot advance a high-water mark.
 */
export const WORKER_GRANT_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * Who authorized a sealed task, signed by the workspace owner's identity key (base64url
 * `signature`, identity key ID `signerKeyId`):
 * - `approval`: Edit/Create/Bash; over `toolApprovalStatement` with `input` = the exact UTF-8 JSON
 *   the user approved (`JSON.stringify` of the tool part input) and `approvedAt` (ms). Workers derive
 *   the operation from this `input` only and accept it within {@link WORKER_APPROVAL_WINDOW_MS}.
 * - `grant`: Read; over `toolGrantStatement` for the chat's Worker selection (tools, `issuedAt` ms).
 */
const workerToolAuthorizationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("approval"),
    input: z.string().max(192 * 1024),
    approvedAt: z.number().int().positive(),
    ...signedFields,
  }),
  z.object({
    kind: z.literal("grant"),
    tools: z.array(z.enum(["read", "edit", "create", "bash"])).max(4),
    skillScopes: workerSkillScopesSchema.optional(),
    issuedAt: z.number().int().positive(),
    ...signedFields,
  }),
]);

export type WorkerToolAuthorization = z.infer<typeof workerToolAuthorizationSchema>;

/**
 * Plaintext of a sealed built-in task request (UTF-8 JSON, padded `content`, sealed with
 * `openRequestSender(...).seal` under {@link workerTaskAad} field `request`). `input` is the unsigned
 * Read input a grant covers. `receipt` names the chat key epoch (base64url public key) the Worker
 * seals the durable receipt to, with the proof the Worker verifies before running anything: the
 * epoch signature and the binding signature over this chat ID, scope, creator and raw picked
 * members.
 */
export const workerSealedTaskRequestSchema = z.object({
  v: z.literal(1),
  workspaceId: z.string().min(1).max(128),
  chatId: z.string().min(1).max(128),
  workerId: z.string().min(1).max(128),
  directory: z.string().min(1).max(4096),
  tool: z.enum(["read", "edit", "create", "bash"]),
  toolCallId: z.string().min(1).max(128),
  stage: z.enum(["read", "preview", "apply", "execute"]),
  executionTarget: workerExecutionTargetSchema.optional(),
  authorization: workerToolAuthorizationSchema,
  input: z
    .string()
    .max(192 * 1024)
    .optional(),
  receipt: z
    .object({
      e2eeId: z.string().min(1).max(128),
      epoch: z.number().int().nonnegative(),
      publicKey: z.string().min(1).max(4096),
      keyId: z.string().min(1).max(128),
      suite: z.number().int().nonnegative(),
      signerKeyId: z.string().min(1).max(128),
      signature: z.string().min(1).max(128),
      bindingSignature: z.string().min(1).max(128),
      scope: z.enum(["personal", "shared", "workspace"]),
      creatorId: z.string().min(1).max(128),
      members: z.array(z.string().min(1).max(128)).max(200),
    })
    .optional(),
});

export type WorkerSealedTaskRequest = z.infer<typeof workerSealedTaskRequestSchema>;

/** Internal sealed operations, never exposed as model-selectable Worker tools. */
export const WORKER_SKILL_TIMEOUT_MS = {
  discover_skills: 5_000,
  read_skill_resource: 10_000,
  install_skill: 120_000,
  trash_skill: 10_000,
  restore_skill: 10_000,
} as const;
export const WORKER_SKILL_INSTALL_OUTPUT_BYTES = 32 * 1024;
export const skillNameSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const skillResourceSchema = z
  .string()
  .max(4096)
  .regex(/^(scripts|references|assets)\/[^\\:\0\r\n]+$/)
  .refine((path) => path.split("/").every((part) => part && part !== "." && part !== ".."));
export const skillSourceSchema = z.enum([".agents", ".config/agents", ".claude"]);
const skillLocation = {
  scope: workerSkillScopeSchema,
  sourceId: skillSourceSchema,
  name: skillNameSchema,
};
const trashEntry = { ...skillLocation, trashedAt: z.number().int().positive() };
export const discoverSkillsSchema = z.strictObject({
  tool: z.literal("discover_skills"),
  scope: workerSkillScopeSchema,
});
export const readSkillResourceSchema = z.strictObject({
  tool: z.literal("read_skill_resource"),
  ...skillLocation,
  resource: skillResourceSchema.optional(),
});
export const skillMutationSchema = z.discriminatedUnion("tool", [
  z.strictObject({
    tool: z.literal("install_skill"),
    scope: workerSkillScopeSchema,
    source: z
      .string()
      .max(2048)
      .regex(
        /^(?:https:\/\/[a-zA-Z0-9.-]+\/|[a-zA-Z0-9][\w-]*\/)[\w.-]+(?:\/[\w.-]+)*(?:[@#][\w./-]+)?$/,
      )
      .refine((source) => !source.split("/").some((part) => part === "." || part === "..")),
    name: skillNameSchema.optional(),
  }),
  z.strictObject({ tool: z.literal("trash_skill"), ...skillLocation }),
  z.strictObject({ tool: z.literal("restore_skill"), ...trashEntry }),
]);
export type SkillMutation = z.infer<typeof skillMutationSchema>;
export type SkillInstall = Extract<SkillMutation, { tool: "install_skill" }>;

/** Agent-runtime constructs this exact argv; the Worker independently checks it against signed input. */
export function skillInstallArgs(input: SkillInstall) {
  const args = ["--yes", "skills@1.11.0", "add", input.source];
  if (input.name) args.push("--skill", input.name);
  args.push("-a", "universal", "--copy");
  if (input.scope === "user") args.push("-g");
  args.push("-y");
  return args;
}

/** Settings never accepts resource reads, shell arguments or a chat receipt. */
export const settingsSkillOperationSchema = z.union([discoverSkillsSchema, skillMutationSchema]);
export type SettingsSkillOperation = z.infer<typeof settingsSkillOperationSchema>;
export const SKILL_SETTINGS_PERMISSION_MS = 60_000;
export const sealedSkillSettingsSchema = z.strictObject({
  v: z.literal(1),
  workspaceId: z.string().min(1).max(128),
  workerId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  directory: workerDirectorySchema,
  issuedAt: z.number().int().positive(),
  input: boundedText(8192),
  installArgs: z.array(z.string().max(2048)).max(12).optional(),
  ...signedFields,
});
export type SealedSkillSettings = z.infer<typeof sealedSkillSettingsSchema>;
export const skillSettingsPermissionSchema = sealedSkillSettingsSchema.omit({ installArgs: true });
export type SkillSettingsPermission = z.infer<typeof skillSettingsPermissionSchema>;

/** A different namespace and parent prevent cross-use of chat ciphertext. */
export function skillSettingsAad(input: {
  workspaceId: string;
  workerId: string;
  requestId: string;
  field: "request" | "result";
}): AadParts {
  return {
    table: "worker_skill_tasks",
    workspace: input.workspaceId,
    parent: input.workerId,
    record: input.requestId,
    field: input.field,
  };
}

/** A chat grant cannot authorize a mutation or implicitly widen to home roots. */
export const workerSealedSkillReadSchema = workerSealedTaskRequestSchema
  .omit({ input: true, tool: true })
  .extend({
    stage: z.literal("read"),
    operation: z.discriminatedUnion("tool", [discoverSkillsSchema, readSkillResourceSchema]),
  })
  .refine(
    ({ authorization, operation }) =>
      authorization.kind === "grant" &&
      authorization.tools.includes("read") &&
      authorization.skillScopes?.includes(operation.scope),
  );
export type WorkerSealedSkillRead = z.infer<typeof workerSealedSkillReadSchema>;
export type SkillReadOperation = WorkerSealedSkillRead["operation"];

function boundedText(bytes: number) {
  return z
    .string()
    .max(bytes)
    .refine((text) => new TextEncoder().encode(text).length <= bytes);
}

export const skillCatalogEntrySchema = z.strictObject({
  ...skillLocation,
  description: z.string().trim().min(1).max(1024),
  resources: z.array(skillResourceSchema).max(256),
});
const skillCatalog = z.array(skillCatalogEntrySchema).max(512);
export const settingsSkillCatalogSchema = z
  .strictObject({
    skills: skillCatalog,
    trash: z.array(z.strictObject(trashEntry)).max(512),
  })
  .refine(
    (catalog) =>
      new TextEncoder().encode(JSON.stringify(catalog)).length <=
      WORKER_SEALED_RESULT_PLAINTEXT_BYTES,
  );
/** Enforce both per-file UTF-8 bounds and the serialized envelope budget. */
export const workerSkillResultSchema = z
  .union([
    z.strictObject({ ok: z.literal(false), code: z.string().regex(/^[A-Z0-9_]{1,80}$/) }),
    z.strictObject({
      ok: z.literal(true),
      tool: z.literal("discover_skills"),
      skills: skillCatalog,
      instructions: boundedText(WORKER_INSTRUCTION_BYTES).optional(),
    }),
    z.strictObject({
      ok: z.literal(true),
      tool: z.literal("read_skill_resource"),
      skillDirectory: z.string().min(1).max(4096),
      content: boundedText(WORKER_EDIT_OUTPUT_BYTES),
    }),
    z.strictObject({
      ok: z.literal(true),
      tool: z.literal("install_skill"),
      names: z.array(skillNameSchema).min(1).max(512),
      output: boundedText(WORKER_SKILL_INSTALL_OUTPUT_BYTES),
    }),
    z.strictObject({ ok: z.literal(true), tool: z.literal("trash_skill"), ...trashEntry }),
    z.strictObject({ ok: z.literal(true), tool: z.literal("restore_skill"), ...skillLocation }),
  ])
  .refine(
    (result) =>
      new TextEncoder().encode(JSON.stringify(result)).length <=
      WORKER_SEALED_RESULT_PLAINTEXT_BYTES,
  );
export type WorkerSkillResult = z.infer<typeof workerSkillResultSchema>;
export type SettingsSkillCatalog = z.infer<typeof settingsSkillCatalogSchema>;

/** The one operation a tool input describes; Create inputs become their Add File patch. */
export type WorkerToolOperation =
  | { tool: "read"; path: string; startLine?: number; maxLines?: number }
  | { tool: "edit" | "create"; patch: string }
  | { tool: "bash"; command: string; timeoutSeconds: number };

/** Whether two derived operations run exactly the same thing (field order is irrelevant). */
export function sameWorkerToolOperation(left: WorkerToolOperation, right: WorkerToolOperation) {
  switch (left.tool) {
    case "read":
      return (
        right.tool === "read" &&
        left.path === right.path &&
        left.startLine === right.startLine &&
        left.maxLines === right.maxLines
      );
    case "edit":
    case "create":
      return right.tool === left.tool && left.patch === right.patch;
    case "bash":
      return (
        right.tool === "bash" &&
        left.command === right.command &&
        left.timeoutSeconds === right.timeoutSeconds
      );
  }
}

const workerToolNames: Record<string, WorkerChatTool> = {
  worker_read: "read",
  worker_edit: "edit",
  worker_create: "create",
  worker_bash: "bash",
};

/** The Worker tool behind a Chatroom tool name (`worker_bash` → `bash`), or `undefined`. */
export function workerChatToolFromToolName(name: string): WorkerChatTool | undefined {
  return Object.hasOwn(workerToolNames, name) ? workerToolNames[name] : undefined;
}

/**
 * Derive the operation from a tool input's JSON with {@link workerToolInputSchemas}. Malformed JSON
 * or input is `null`. Workers run only the operation derived here from signed or grant-covered input.
 */
export function parseWorkerToolInput(
  tool: WorkerChatTool,
  input: string,
): WorkerToolOperation | null {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }

  switch (tool) {
    case "read": {
      const parsed = workerToolInputSchemas.read.safeParse(value);
      return parsed.success ? { tool, ...parsed.data } : null;
    }
    case "edit": {
      const parsed = workerToolInputSchemas.edit.safeParse(value);
      return parsed.success ? { tool, patch: parsed.data.patch } : null;
    }
    case "create": {
      const parsed = workerToolInputSchemas.create.safeParse(value);
      if (!parsed.success) return null;
      return { tool, patch: workerCreatePatch(parsed.data.path, parsed.data.content) };
    }
    case "bash": {
      const parsed = workerToolInputSchemas.bash.safeParse(value);
      if (!parsed.success) return null;
      return { tool, command: parsed.data.command, timeoutSeconds: parsed.data.timeout };
    }
  }
}

/**
 * A user's approval of one call: Ed25519 `signature` (base64url) by identity key `signerKeyId` over
 * `toolApprovalStatement`, with `input`, the exact JSON text that was signed (`JSON.stringify` of the
 * tool part input the user saw), and `approvedAt`, the signing client's clock in milliseconds.
 * Sent in the chat request body's `approvals` by tool call ID; verified by the Worker, never the
 * server.
 */
export const workerApprovalSignatureSchema = z.object({
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  signerKeyId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  input: z.string().max(64 * 1024),
  approvedAt: z.number().int().positive(),
});

export type WorkerApprovalSignature = z.infer<typeof workerApprovalSignatureSchema>;

/** At most this many approvals travel with one chat request (one assistant step's calls). */
export const MAX_REQUEST_APPROVALS = 32;

/** The chat request body's `approvals`: `{ [toolCallId]: WorkerApprovalSignature }`. */
export const workerApprovalsSchema = z
  .record(z.string().min(1).max(128), workerApprovalSignatureSchema)
  .refine((entries) => Object.keys(entries).length <= MAX_REQUEST_APPROVALS);
