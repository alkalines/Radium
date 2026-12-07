CREATE TABLE "e2ee_invites" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"invite_id" text NOT NULL,
	"invited_user_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"sealed" bytea NOT NULL,
	"owner_secret" bytea NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2ee_join_requests" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"key_id" text NOT NULL,
	"source" text NOT NULL,
	"mac" bytea,
	"owner_secret" bytea,
	"source_id" text,
	"epoch" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "e2ee_join_requests_source_check" CHECK ("source" in ('invite', 'phrase', 'request'))
);
--> statement-breakpoint
CREATE TABLE "e2ee_phrases" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"phrase_id" text NOT NULL,
	"wrapper" bytea NOT NULL,
	"owner_secret" bytea NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2ee_rosters" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"body" bytea NOT NULL,
	"signature" bytea NOT NULL,
	"signer_key_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2ee_trust_stores" (
	"user_id" text PRIMARY KEY,
	"version" integer NOT NULL,
	"envelope" bytea NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2ee_workspace_epochs" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"suite" integer NOT NULL,
	"member_key_id" text NOT NULL,
	"member_public_key" bytea NOT NULL,
	"owner_key_id" text NOT NULL,
	"owner_public_key" bytea NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"roster_archive_hash" text
);
--> statement-breakpoint
CREATE TABLE "e2ee_workspace_grants" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"purpose" text NOT NULL,
	"user_id" text NOT NULL,
	"recipient_key_id" text NOT NULL,
	"granter_user_id" text NOT NULL,
	"granter_key_id" text NOT NULL,
	"sealed" bytea NOT NULL,
	"signature" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "e2ee_workspace_grants_purpose_check" CHECK ("purpose" in ('member', 'owner'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_invites_invite_id_key" ON "e2ee_invites" ("invite_id");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_invites_workspace_id_invited_user_id_key" ON "e2ee_invites" ("workspace_id","invited_user_id");--> statement-breakpoint
CREATE INDEX "e2ee_invites_expires_at_idx" ON "e2ee_invites" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_join_requests_identity_key" ON "e2ee_join_requests" ("workspace_id","user_id","key_id");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_phrases_workspace_id_epoch_key" ON "e2ee_phrases" ("workspace_id","epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_rosters_workspace_id_version_key" ON "e2ee_rosters" ("workspace_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_workspace_epochs_workspace_id_epoch_key" ON "e2ee_workspace_epochs" ("workspace_id","epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_workspace_grants_recipient_key" ON "e2ee_workspace_grants" ("workspace_id","user_id","epoch","purpose");--> statement-breakpoint
CREATE INDEX "e2ee_workspace_grants_workspace_id_epoch_idx" ON "e2ee_workspace_grants" ("workspace_id","epoch");--> statement-breakpoint
ALTER TABLE "e2ee_invites" ADD CONSTRAINT "e2ee_invites_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_invites" ADD CONSTRAINT "e2ee_invites_invited_user_id_user_id_fkey" FOREIGN KEY ("invited_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_invites" ADD CONSTRAINT "e2ee_invites_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_join_requests" ADD CONSTRAINT "e2ee_join_requests_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_join_requests" ADD CONSTRAINT "e2ee_join_requests_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_phrases" ADD CONSTRAINT "e2ee_phrases_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_phrases" ADD CONSTRAINT "e2ee_phrases_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_rosters" ADD CONSTRAINT "e2ee_rosters_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_trust_stores" ADD CONSTRAINT "e2ee_trust_stores_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_workspace_epochs" ADD CONSTRAINT "e2ee_workspace_epochs_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_workspace_epochs" ADD CONSTRAINT "e2ee_workspace_epochs_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_workspace_grants" ADD CONSTRAINT "e2ee_workspace_grants_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_workspace_grants" ADD CONSTRAINT "e2ee_workspace_grants_granter_user_id_user_id_fkey" FOREIGN KEY ("granter_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_workspace_grants" ADD CONSTRAINT "e2ee_workspace_grants_epoch_fk" FOREIGN KEY ("workspace_id","epoch") REFERENCES "e2ee_workspace_epochs"("workspace_id","epoch") ON DELETE CASCADE;