CREATE TABLE "chat_files" (
	"chat_id" text,
	"file_id" text,
	CONSTRAINT "chat_files_pkey" PRIMARY KEY("chat_id","file_id")
);
--> statement-breakpoint
CREATE TABLE "chat_members" (
	"chat_id" text,
	"user_id" text,
	"workspace_id" text NOT NULL,
	CONSTRAINT "chat_members_pkey" PRIMARY KEY("chat_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "chat_messages" (
	"id" text PRIMARY KEY,
	"chat_id" text NOT NULL,
	"position" integer NOT NULL,
	"message_id" text NOT NULL,
	"revision" integer NOT NULL,
	"capsule_id" text NOT NULL,
	"envelope" bytea NOT NULL,
	CONSTRAINT "chat_messages_position_check" CHECK ("position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "chats" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope" text NOT NULL,
	"project_id" text,
	"e2ee_id" text NOT NULL,
	"key_epoch" integer NOT NULL,
	"rekey" boolean DEFAULT false NOT NULL,
	"sealed_title" bytea,
	"sealed_title_epoch" integer,
	"sealed_queue" bytea,
	"sealed_queue_epoch" integer,
	"pinned_at" timestamp with time zone,
	"last_interaction_at" timestamp with time zone DEFAULT now() NOT NULL,
	"active_stream_id" text,
	"interruption" text,
	"builtin_tool_sets" text[],
	"disabled_builtin_tool_sets" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chats_scope_check" CHECK ("scope" in ('personal', 'shared', 'workspace')),
	CONSTRAINT "chats_sealed_title_check" CHECK (("sealed_title" is null) = ("sealed_title_epoch" is null)),
	CONSTRAINT "chats_sealed_queue_check" CHECK (("sealed_queue" is null) = ("sealed_queue_epoch" is null)),
	CONSTRAINT "chats_key_epoch_check" CHECK ("key_epoch" >= 1),
	CONSTRAINT "chats_tool_override_check" CHECK (("builtin_tool_sets" is null) = ("disabled_builtin_tool_sets" is null))
);
--> statement-breakpoint
CREATE TABLE "e2ee_capsules" (
	"id" text PRIMARY KEY,
	"chat_id" text NOT NULL,
	"capsule_id" text NOT NULL,
	"chat_epoch" integer NOT NULL,
	"capsule" bytea NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2ee_chat_key_wraps" (
	"id" text PRIMARY KEY,
	"chat_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"chat_epoch" integer NOT NULL,
	"recipient" text NOT NULL,
	"user_id" text,
	"workspace_epoch" integer,
	"recipient_key_id" text NOT NULL,
	"sealed" bytea NOT NULL,
	CONSTRAINT "e2ee_chat_key_wraps_recipient_check" CHECK (("recipient" = 'identity' and "user_id" is not null and "workspace_epoch" is null) or ("recipient" = 'workspace' and "user_id" is null and "workspace_epoch" is not null))
);
--> statement-breakpoint
CREATE TABLE "e2ee_chat_keys" (
	"id" text PRIMARY KEY,
	"chat_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"key_id" text NOT NULL,
	"suite" integer NOT NULL,
	"public_key" bytea NOT NULL,
	"signer_user_id" text,
	"signer_key_id" text,
	"signature" bytea,
	"binding_signature" bytea,
	"binding_members" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "e2ee_chat_keys_signer_check" CHECK (("signature" is null) = ("signer_key_id" is null) and ("signature" is null) = ("signer_user_id" is null) and ("binding_signature" is null or "signature" is not null))
);
--> statement-breakpoint
CREATE TABLE "chat_mcp_servers" (
	"chat_id" text,
	"mcp_server_id" text,
	CONSTRAINT "chat_mcp_servers_pkey" PRIMARY KEY("chat_id","mcp_server_id")
);
--> statement-breakpoint
CREATE TABLE "mcp_servers" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"user_id" text,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"transport" text DEFAULT 'http' NOT NULL,
	"auth_type" text NOT NULL,
	"preview" jsonb,
	"code_mode" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_servers_transport_check" CHECK ("transport" in ('http')),
	CONSTRAINT "mcp_servers_auth_type_check" CHECK ("auth_type" in ('none', 'bearer'))
);
--> statement-breakpoint
CREATE TABLE "workspace_default_mcp_servers" (
	"workspace_id" text,
	"mcp_server_id" text,
	CONSTRAINT "workspace_default_mcp_servers_pkey" PRIMARY KEY("workspace_id","mcp_server_id")
);
--> statement-breakpoint
-- Uploads stored before chat attachments existed (T2) are unencrypted and referenced by nothing;
-- every file now carries its E2EE metadata, so they are dropped (their blobs become orphans).
DELETE FROM "files";--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "e2ee_file_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "e2ee_parent" text NOT NULL;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "capsule" bytea NOT NULL;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "chat_epoch" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" DROP COLUMN "mcp_server_ids";--> statement-breakpoint
CREATE INDEX "chat_files_file_id_idx" ON "chat_files" ("file_id");--> statement-breakpoint
CREATE INDEX "files_created_at_idx" ON "files" ("created_at");--> statement-breakpoint
CREATE INDEX "chat_members_workspace_id_user_id_idx" ON "chat_members" ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_chat_id_position_key" ON "chat_messages" ("chat_id","position");--> statement-breakpoint
CREATE INDEX "chats_workspace_id_last_interaction_at_idx" ON "chats" ("workspace_id","last_interaction_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "chats_workspace_id_user_id_idx" ON "chats" ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "chats_workspace_id_pinned_at_idx" ON "chats" ("workspace_id","pinned_at" DESC NULLS LAST) WHERE "pinned_at" is not null;--> statement-breakpoint
CREATE INDEX "chats_project_id_last_interaction_at_idx" ON "chats" ("project_id","last_interaction_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "chats_user_id_idx" ON "chats" ("user_id");--> statement-breakpoint
CREATE INDEX "chats_active_stream_id_idx" ON "chats" ("id") WHERE "active_stream_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_capsules_chat_id_capsule_id_key" ON "e2ee_capsules" ("chat_id","capsule_id");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_chat_key_wraps_recipient_key" ON "e2ee_chat_key_wraps" ("chat_id","chat_epoch","recipient_key_id");--> statement-breakpoint
CREATE INDEX "e2ee_chat_key_wraps_workspace_epoch_idx" ON "e2ee_chat_key_wraps" ("workspace_id","workspace_epoch") WHERE "recipient" = 'workspace';--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_chat_keys_chat_id_epoch_key" ON "e2ee_chat_keys" ("chat_id","epoch");--> statement-breakpoint
CREATE INDEX "chat_mcp_servers_mcp_server_id_idx" ON "chat_mcp_servers" ("mcp_server_id");--> statement-breakpoint
CREATE INDEX "mcp_servers_workspace_id_created_at_idx" ON "mcp_servers" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "workspace_default_mcp_servers_mcp_server_id_idx" ON "workspace_default_mcp_servers" ("mcp_server_id");--> statement-breakpoint
ALTER TABLE "chat_files" ADD CONSTRAINT "chat_files_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_files" ADD CONSTRAINT "chat_files_file_id_files_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_completions" ADD CONSTRAINT "chat_completions_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_capsule_fk" FOREIGN KEY ("chat_id","capsule_id") REFERENCES "e2ee_capsules"("chat_id","capsule_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "e2ee_capsules" ADD CONSTRAINT "e2ee_capsules_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_chat_key_wraps" ADD CONSTRAINT "e2ee_chat_key_wraps_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_chat_key_wraps" ADD CONSTRAINT "e2ee_chat_key_wraps_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_chat_key_wraps" ADD CONSTRAINT "e2ee_chat_key_wraps_epoch_fk" FOREIGN KEY ("chat_id","chat_epoch") REFERENCES "e2ee_chat_keys"("chat_id","epoch") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_chat_keys" ADD CONSTRAINT "e2ee_chat_keys_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_mcp_servers" ADD CONSTRAINT "chat_mcp_servers_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_mcp_servers" ADD CONSTRAINT "chat_mcp_servers_mcp_server_id_mcp_servers_id_fkey" FOREIGN KEY ("mcp_server_id") REFERENCES "mcp_servers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "workspace_default_mcp_servers" ADD CONSTRAINT "workspace_default_mcp_servers_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_default_mcp_servers" ADD CONSTRAINT "workspace_default_mcp_servers_mcp_server_id_mcp_servers_id_fkey" FOREIGN KEY ("mcp_server_id") REFERENCES "mcp_servers"("id") ON DELETE CASCADE;