CREATE TABLE "account" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"registration_record" text,
	"opaque_credential_version" text,
	"opaque_key_stretching" text
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2ee_identities" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"key_id" text NOT NULL,
	"suite" integer NOT NULL,
	"encryption_public_key" bytea NOT NULL,
	"signing_public_key" bytea NOT NULL,
	"secrets" bytea NOT NULL,
	"self_signature" bytea NOT NULL,
	"recovery_wrapper" bytea NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "e2ee_identities_status_check" CHECK ("status" in ('pending', 'active', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "e2ee_key_bundles" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"credential_version" text NOT NULL,
	"identity_id" text NOT NULL,
	"password_wrapper" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_members" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_settings" (
	"workspace_id" text PRIMARY KEY,
	"default_model" text,
	"title_model" text,
	"enable_chain_of_thought" boolean,
	"telemetry" jsonb,
	"builtin_tool_sets" text[] DEFAULT '{}'::text[] NOT NULL,
	"disabled_builtin_tool_sets" text[] DEFAULT '{}'::text[] NOT NULL,
	"mcp_server_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"worker_tools" text[] DEFAULT '{}'::text[] NOT NULL,
	"routing" jsonb,
	"limits" jsonb,
	"system_prompt" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" text PRIMARY KEY,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"icon" text,
	"color" text,
	"archived_at" timestamp with time zone,
	"key_epoch" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "secret_events" (
	"id" text PRIMARY KEY,
	"secret_id" text NOT NULL,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secret_events_type_check" CHECK ("type" in ('created', 'updated', 'deleted', 'rotated'))
);
--> statement-breakpoint
CREATE TABLE "secrets" (
	"id" text PRIMARY KEY,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"encrypted_value" text NOT NULL,
	"iv" text NOT NULL,
	"wrapped_dek" text NOT NULL,
	"dek_iv" text NOT NULL,
	"key_version" integer NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" text PRIMARY KEY,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"dedupe_key" text,
	"locked_until" timestamp with time zone,
	"lease_owner" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" text PRIMARY KEY,
	"uploader_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"size" integer NOT NULL,
	"content_type" text NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "log_events" (
	"id" text PRIMARY KEY,
	"actor_id" text,
	"version" smallint NOT NULL,
	"level" text NOT NULL,
	"event" text NOT NULL,
	"message" text,
	"source" text NOT NULL,
	"product" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_id" text,
	"trace_id" text,
	"correlation_session_id" text,
	"metadata" jsonb,
	CONSTRAINT "log_events_level_check" CHECK ("level" in ('debug', 'info', 'warn', 'error'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "account_provider_id_account_id_key" ON "account" ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_identities_key_id_key" ON "e2ee_identities" ("key_id");--> statement-breakpoint
CREATE INDEX "e2ee_identities_user_id_status_idx" ON "e2ee_identities" ("user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_identities_one_active_per_user" ON "e2ee_identities" ("user_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_key_bundles_user_id_credential_version_key" ON "e2ee_key_bundles" ("user_id","credential_version");--> statement-breakpoint
CREATE INDEX "e2ee_key_bundles_identity_id_idx" ON "e2ee_key_bundles" ("identity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_members_workspace_id_user_id_idx" ON "workspace_members" ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "workspace_members_user_id_idx" ON "workspace_members" ("user_id");--> statement-breakpoint
CREATE INDEX "workspaces_owner_id_idx" ON "workspaces" ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_namespace_name_key" ON "secrets" ("namespace","name");--> statement-breakpoint
CREATE INDEX "secrets_key_version_idx" ON "secrets" ("key_version");--> statement-breakpoint
CREATE INDEX "jobs_queued_idx" ON "jobs" ("run_at") WHERE "state" = 'queued';--> statement-breakpoint
CREATE INDEX "jobs_running_idx" ON "jobs" ("locked_until") WHERE "state" = 'running';--> statement-breakpoint
CREATE INDEX "jobs_finished_idx" ON "jobs" ("finished_at") WHERE "finished_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_dedupe_key_idx" ON "jobs" ("dedupe_key") WHERE "state" = 'queued' and "dedupe_key" is not null;--> statement-breakpoint
CREATE INDEX "files_workspace_id_idx" ON "files" ("workspace_id");--> statement-breakpoint
CREATE INDEX "files_uploader_id_idx" ON "files" ("uploader_id");--> statement-breakpoint
CREATE INDEX "log_events_actor_received_at_idx" ON "log_events" ("actor_id","received_at");--> statement-breakpoint
CREATE INDEX "log_events_received_at_idx" ON "log_events" ("received_at");--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_identities" ADD CONSTRAINT "e2ee_identities_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_key_bundles" ADD CONSTRAINT "e2ee_key_bundles_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_key_bundles" ADD CONSTRAINT "e2ee_key_bundles_identity_id_e2ee_identities_id_fkey" FOREIGN KEY ("identity_id") REFERENCES "e2ee_identities"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_uploader_id_user_id_fkey" FOREIGN KEY ("uploader_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "log_events" ADD CONSTRAINT "log_events_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE SET NULL;