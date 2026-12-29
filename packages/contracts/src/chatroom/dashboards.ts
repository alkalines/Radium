import { ENCRYPTION_PUBLIC_KEY_BYTES } from "radium-crypto";
import { z } from "zod";

import { bytesField } from "../e2ee/account";
import {
  chatKeyInputSchema,
  chatKeyRowSchema,
  chatKeysSetupSchema,
  chatWrapRowSchema,
  MAX_CHAT_WRAPS,
  MAX_SEALED_TITLE_BYTES,
  wrapInputSchema,
} from "../e2ee/chat-keys";
import { boxField, historicalIdentitySchema, positiveIntSchema, userIdSchema } from "../e2ee/keys";
import { chatScopeSchema, MAX_CHAT_MEMBERS } from "./chat";

/*
 * Dashboards: saved OpenUI programs with their own audience and keys. Shared by the server, the
 * model's tools and the web client. Dashboards reuse the chat key wire shapes, so a wrap's
 * `chatEpoch` names the dashboard's key epoch here.
 */

/** Largest program, in UTF-8 bytes. */
export const MAX_DASHBOARD_PROGRAM_BYTES = 64 * 1024;
export const MAX_DASHBOARD_TITLE_LENGTH = 200;
/** Largest sealed program: {@link MAX_DASHBOARD_PROGRAM_BYTES} plus padding and the capsule. */
export const MAX_SEALED_DASHBOARD_PROGRAM_BYTES = 96 * 1024;
/** Dashboards one person may always allow in one chat; each travels with every turn. */
export const MAX_ALWAYS_ALLOWED_DASHBOARDS = 10;
/** Tool calls one viewer may have running at once, over all dashboards and Tabs. */
export const MAX_RUNNING_DASHBOARD_CALLS = 6;

/** What a revision records about the change that wrote it. */
export const DASHBOARD_ACTIONS = ["create", "edit", "rename", "restore"] as const;
export type DashboardAction = (typeof DASHBOARD_ACTIONS)[number];

/** `ask`: the person answers. `allow`: their unlocked browser answers for them. */
export const POLICY_CHOICES = ["ask", "allow"] as const;
export const permissionPolicySchema = z.object({
  createDashboards: z.enum(POLICY_CHOICES),
  editDashboards: z.enum(POLICY_CHOICES),
});
export type PermissionPolicy = z.infer<typeof permissionPolicySchema>;

export const dashboardIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "Expected a dashboard id.");

export const dashboardTitleSchema = z
  .string()
  .trim()
  .min(1, "A dashboard needs a title.")
  .max(MAX_DASHBOARD_TITLE_LENGTH);

const programSchema = z
  .string()
  .min(1)
  .refine(
    (program) => new TextEncoder().encode(program).length <= MAX_DASHBOARD_PROGRAM_BYTES,
    "Dashboard programs must fit in 64 KiB.",
  );

/** What a revision seals. */
export const dashboardContentSchema = z.object({
  title: dashboardTitleSchema,
  program: programSchema,
});
export type DashboardContent = z.infer<typeof dashboardContentSchema>;

/**
 * A sealed {@link DashboardContent}: title and program in separate boxes, so lists read titles
 * without the programs. Both name the revision they belong to in their AAD.
 */
export const sealedDashboardSchema = z.strictObject({
  epoch: positiveIntSchema,
  title: boxField(MAX_SEALED_TITLE_BYTES),
  program: boxField(MAX_SEALED_DASHBOARD_PROGRAM_BYTES),
});
export type SealedDashboard = z.output<typeof sealedDashboardSchema>;
export type SealedDashboardWire = z.input<typeof sealedDashboardSchema>;

export const dashboardCreateSchema = z.object({
  workspace: z.string().min(1).max(64),
  id: dashboardIdSchema,
  draftId: z.string().min(1).max(64),
  /** The chat whose reply carries the draft. */
  chatId: z.string().min(1).max(64),
  scope: chatScopeSchema,
  members: z.array(userIdSchema).max(MAX_CHAT_MEMBERS).optional(),
  /** Unlike a chat's, a dashboard's first epoch must already be signed and bound. */
  keys: chatKeysSetupSchema,
  content: sealedDashboardSchema,
});

/** A change saved from the page; it applies only while `base` is still the latest revision. */
export const dashboardReviseSchema = z.object({
  action: z.enum(["rename", "restore"]),
  base: positiveIntSchema,
  content: sealedDashboardSchema,
});

/** A new epoch, its wraps, and the latest revision resealed to it. */
export const dashboardRotationSchema = z.object({
  epoch: chatKeyInputSchema,
  wraps: z.array(wrapInputSchema).max(MAX_CHAT_WRAPS),
  base: positiveIntSchema,
  content: sealedDashboardSchema,
});

export const dashboardAudienceSchema = z.object({
  scope: chatScopeSchema,
  members: z.array(userIdSchema).max(MAX_CHAT_MEMBERS).optional(),
  keys: dashboardRotationSchema,
});

/** A dashboard as lists and its page show it. Titles and programs stay sealed. */
export const dashboardViewSchema = z.object({
  id: z.string(),
  workspace: z.string(),
  e2eeId: z.string(),
  scope: chatScopeSchema,
  creator: z.object({ id: z.string(), name: z.string() }),
  enabled: z.boolean(),
  agentsLocked: z.boolean(),
  /** May rename, restore, turn off, lock, delete and answer for chats. */
  canManage: z.boolean(),
  /** The creator, who alone changes the audience. */
  isCreator: z.boolean(),
  /** The draft the reader saved this dashboard from; `null` for everyone but the creator. */
  draft: z.string().nullable(),
  revision: z.number(),
  /** The latest revision's sealed title; `null` for a viewer while the dashboard is off. */
  title: z.object({ epoch: z.number(), box: z.string() }).nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type DashboardView = z.infer<typeof dashboardViewSchema>;

/** A stored revision's boxes, as the server serves them. */
export const servedDashboardSchema = z.object({
  revision: z.number(),
  epoch: z.number(),
  title: z.string(),
  program: z.string(),
});
export type ServedDashboard = z.infer<typeof servedDashboardSchema>;

/** A dashboard as its own page reads it: the view plus the latest revision. */
export const dashboardDetailSchema = dashboardViewSchema.extend({
  content: servedDashboardSchema.nullable(),
});
export type DashboardDetail = z.infer<typeof dashboardDetailSchema>;

export const managedDashboardSchema = dashboardViewSchema.extend({
  /** Chats always allowed, by any manager. */
  allowedChats: z.number(),
});

/** Key state of one dashboard for a reader, like `chatKeysResultSchema`. */
export const dashboardKeysResultSchema = z.object({
  dashboard: z.string(),
  workspace: z.string(),
  e2eeId: z.string(),
  keyEpoch: z.number(),
  scope: chatScopeSchema,
  creatorId: z.string(),
  rekey: z.boolean(),
  staleForWorkspace: z.boolean(),
  members: z.array(z.string()).max(MAX_CHAT_MEMBERS),
  epochs: z.array(chatKeyRowSchema),
  wraps: z.array(chatWrapRowSchema),
  /** Who signed `epochs`, also after they left the workspace; clients still decide on trust. */
  signers: z.array(historicalIdentitySchema),
});
export type DashboardKeysResult = z.infer<typeof dashboardKeysResultSchema>;

export const dashboardHistoryEntrySchema = z.object({
  revision: z.number(),
  action: z.enum(DASHBOARD_ACTIONS),
  /** `null` once the account is deleted. */
  user: z.object({ id: z.string(), name: z.string() }).nullable(),
  /**
   * The source chat. `canOpen` is false alike for a deleted chat and one the reader cannot open,
   * so the history does not reveal which it is.
   */
  chat: z.object({ id: z.string(), canOpen: z.boolean() }).nullable(),
  createdAt: z.number(),
});
export type DashboardHistoryEntry = z.infer<typeof dashboardHistoryEntrySchema>;

/** A chat whose model is always allowed on one person's turns. */
export const dashboardAllowedChatSchema = z.object({
  chat: z.object({ id: z.string(), canOpen: z.boolean() }),
  user: z.object({ id: z.string(), name: z.string() }),
  createdAt: z.number(),
});

/** Answers of the permission prompt. */
export const DASHBOARD_ANSWERS = ["once", "always", "deny"] as const;
export type DashboardAnswer = (typeof DASHBOARD_ANSWERS)[number];

/** The dashboard key a turn may seal an edit to; checked against the current bound epoch. */
export const dashboardRecipientSchema = z.object({
  e2eeId: z.string().min(1).max(64),
  epoch: positiveIntSchema,
  publicKey: bytesField(ENCRYPTION_PUBLIC_KEY_BYTES),
});

/**
 * A saved dashboard as the sender's browser hands it to a turn, decrypted like the message
 * history. The server uses it only while a stored permission covers it.
 */
export const openedDashboardSchema = z.object({
  id: dashboardIdSchema,
  revision: positiveIntSchema,
  ...dashboardContentSchema.shape,
  recipientKey: dashboardRecipientSchema,
});
export type OpenedDashboard = z.output<typeof openedDashboardSchema>;
export type OpenedDashboardWire = z.input<typeof openedDashboardSchema>;

/**
 * `dashboards` of a turn request: the always-allowed ones, and while a paused reply continues also
 * those allowed once for it.
 */
export const turnDashboardsSchema = z
  .array(openedDashboardSchema)
  .max(2 * MAX_ALWAYS_ALLOWED_DASHBOARDS);

/**
 * What a permission prompt is about, resolved by the server and never taken from the model's text.
 * A paused virtual command carries it as JSON in the approval request's reason.
 */
export const dashboardPromptSchema = z.object({
  dashboard: dashboardIdSchema,
  action: z.enum(["read", "change"]),
});
export type DashboardPrompt = z.infer<typeof dashboardPromptSchema>;

/** AAD of a program handed to a waiting Code Mode call: the chat, the dashboard and the key. */
export function dashboardHandoverAad(input: {
  workspace: string;
  chatId: string;
  dashboard: string;
}) {
  return {
    table: "codemode_dashboard",
    workspace: input.workspace,
    parent: input.chatId,
    record: input.dashboard,
    field: "program",
  };
}

/** An unsaved draft, stored in the reply's metadata and so sealed with the reply. */
export const dashboardDraftSchema = z.object({
  id: z.string().min(1).max(64),
  ...dashboardContentSchema.shape,
  /** The `server.tool` names its queries and mutations call. */
  sources: z.array(z.string()),
});
export type DashboardDraft = z.infer<typeof dashboardDraftSchema>;

/** A saved edit, for the reply's card. */
export const dashboardEditSchema = z.object({
  dashboard: z.string(),
  title: z.string(),
  revision: z.number(),
});
export type DashboardEdit = z.infer<typeof dashboardEditSchema>;

/** The dashboard part of a reply's metadata. */
export const dashboardMetadataSchema = z.object({
  dashboardDrafts: z.array(dashboardDraftSchema).optional(),
  dashboardEdits: z.array(dashboardEditSchema).optional(),
});
export type DashboardMetadata = z.infer<typeof dashboardMetadataSchema>;

/** One tool call of a rendered dashboard. `args` is untrusted input of the viewer's browser. */
const dashboardCallShape = {
  server: z.string().min(1).max(128),
  tool: z.string().min(1).max(256),
  args: z.record(z.string(), z.unknown()),
};
export const dashboardRunSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("query"), ...dashboardCallShape }),
  z.object({
    kind: z.literal("mutation"),
    ...dashboardCallShape,
    /** Single-use token of `dashboards.approve` for exactly this call. */
    approval: z.string().min(1).max(64),
  }),
]);
export const dashboardApproveSchema = z.object(dashboardCallShape);
