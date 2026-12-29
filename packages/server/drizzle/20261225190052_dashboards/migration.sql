CREATE TABLE "dashboard_chat_permissions" (
	"dashboard_id" text,
	"chat_id" text,
	"user_id" text,
	"allowed" boolean NOT NULL,
	"reply_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dashboard_chat_permissions_pkey" PRIMARY KEY("dashboard_id","chat_id","user_id"),
	CONSTRAINT "dashboard_chat_permissions_deny_check" CHECK ("allowed" or "reply_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "dashboard_members" (
	"dashboard_id" text,
	"user_id" text,
	"workspace_id" text NOT NULL,
	CONSTRAINT "dashboard_members_pkey" PRIMARY KEY("dashboard_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "dashboard_revisions" (
	"dashboard_id" text,
	"revision" integer,
	"key_epoch" integer NOT NULL,
	"sealed_title" bytea NOT NULL,
	"sealed_program" bytea NOT NULL,
	"action" text NOT NULL,
	"user_id" text,
	"chat_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dashboard_revisions_pkey" PRIMARY KEY("dashboard_id","revision"),
	CONSTRAINT "dashboard_revisions_action_check" CHECK ("action" in ('create', 'edit', 'rename', 'restore'))
);
--> statement-breakpoint
CREATE TABLE "dashboards" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope" text NOT NULL,
	"draft_id" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"agents_locked" boolean DEFAULT false NOT NULL,
	"e2ee_id" text NOT NULL,
	"key_epoch" integer NOT NULL,
	"rekey" boolean DEFAULT false NOT NULL,
	"latest_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dashboards_scope_check" CHECK ("scope" in ('personal', 'shared', 'workspace')),
	CONSTRAINT "dashboards_key_epoch_check" CHECK ("key_epoch" >= 1),
	CONSTRAINT "dashboards_latest_revision_check" CHECK ("latest_revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "e2ee_dashboard_key_wraps" (
	"id" text PRIMARY KEY,
	"dashboard_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"dashboard_epoch" integer NOT NULL,
	"recipient" text NOT NULL,
	"user_id" text,
	"workspace_epoch" integer,
	"recipient_key_id" text NOT NULL,
	"sealed" bytea NOT NULL,
	CONSTRAINT "e2ee_dashboard_key_wraps_recipient_check" CHECK (("recipient" = 'identity' and "user_id" is not null and "workspace_epoch" is null) or ("recipient" = 'workspace' and "user_id" is null and "workspace_epoch" is not null))
);
--> statement-breakpoint
CREATE TABLE "e2ee_dashboard_keys" (
	"id" text PRIMARY KEY,
	"dashboard_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"key_id" text NOT NULL,
	"suite" integer NOT NULL,
	"public_key" bytea NOT NULL,
	"signer_user_id" text NOT NULL,
	"signer_key_id" text NOT NULL,
	"signature" bytea NOT NULL,
	"binding_signature" bytea NOT NULL,
	"binding_members" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "permission_policies" (
	"workspace_id" text,
	"user_id" text,
	"create_dashboards" text DEFAULT 'ask' NOT NULL,
	"edit_dashboards" text DEFAULT 'ask' NOT NULL,
	CONSTRAINT "permission_policies_pkey" PRIMARY KEY("workspace_id","user_id"),
	CONSTRAINT "permission_policies_choice_check" CHECK ("create_dashboards" in ('ask', 'allow') and "edit_dashboards" in ('ask', 'allow'))
);
--> statement-breakpoint
CREATE INDEX "dashboard_chat_permissions_chat_id_user_id_idx" ON "dashboard_chat_permissions" ("chat_id","user_id");--> statement-breakpoint
CREATE INDEX "dashboard_chat_permissions_user_id_idx" ON "dashboard_chat_permissions" ("user_id");--> statement-breakpoint
CREATE INDEX "dashboard_members_workspace_id_user_id_idx" ON "dashboard_members" ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "dashboard_revisions_user_id_idx" ON "dashboard_revisions" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dashboards_draft_id_user_id_key" ON "dashboards" ("draft_id","user_id");--> statement-breakpoint
CREATE INDEX "dashboards_workspace_id_updated_at_idx" ON "dashboards" ("workspace_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "dashboards_user_id_idx" ON "dashboards" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_dashboard_key_wraps_recipient_key" ON "e2ee_dashboard_key_wraps" ("dashboard_id","dashboard_epoch","recipient_key_id");--> statement-breakpoint
CREATE INDEX "e2ee_dashboard_key_wraps_workspace_epoch_idx" ON "e2ee_dashboard_key_wraps" ("workspace_id","workspace_epoch") WHERE "recipient" = 'workspace';--> statement-breakpoint
CREATE INDEX "e2ee_dashboard_key_wraps_user_id_idx" ON "e2ee_dashboard_key_wraps" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_dashboard_keys_dashboard_id_epoch_key" ON "e2ee_dashboard_keys" ("dashboard_id","epoch");--> statement-breakpoint
CREATE INDEX "permission_policies_user_id_idx" ON "permission_policies" ("user_id");--> statement-breakpoint
ALTER TABLE "dashboard_chat_permissions" ADD CONSTRAINT "dashboard_chat_permissions_dashboard_id_dashboards_id_fkey" FOREIGN KEY ("dashboard_id") REFERENCES "dashboards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboard_chat_permissions" ADD CONSTRAINT "dashboard_chat_permissions_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboard_chat_permissions" ADD CONSTRAINT "dashboard_chat_permissions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboard_members" ADD CONSTRAINT "dashboard_members_dashboard_id_dashboards_id_fkey" FOREIGN KEY ("dashboard_id") REFERENCES "dashboards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboard_members" ADD CONSTRAINT "dashboard_members_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboard_members" ADD CONSTRAINT "dashboard_members_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboard_revisions" ADD CONSTRAINT "dashboard_revisions_dashboard_id_dashboards_id_fkey" FOREIGN KEY ("dashboard_id") REFERENCES "dashboards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboard_revisions" ADD CONSTRAINT "dashboard_revisions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "dashboard_revisions" ADD CONSTRAINT "dashboard_revisions_epoch_fk" FOREIGN KEY ("dashboard_id","key_epoch") REFERENCES "e2ee_dashboard_keys"("dashboard_id","epoch") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboards" ADD CONSTRAINT "dashboards_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dashboards" ADD CONSTRAINT "dashboards_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_dashboard_key_wraps" ADD CONSTRAINT "e2ee_dashboard_key_wraps_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_dashboard_key_wraps" ADD CONSTRAINT "e2ee_dashboard_key_wraps_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_dashboard_key_wraps" ADD CONSTRAINT "e2ee_dashboard_key_wraps_epoch_fk" FOREIGN KEY ("dashboard_id","dashboard_epoch") REFERENCES "e2ee_dashboard_keys"("dashboard_id","epoch") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_dashboard_keys" ADD CONSTRAINT "e2ee_dashboard_keys_dashboard_id_dashboards_id_fkey" FOREIGN KEY ("dashboard_id") REFERENCES "dashboards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "permission_policies" ADD CONSTRAINT "permission_policies_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "permission_policies" ADD CONSTRAINT "permission_policies_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;