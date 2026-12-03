CREATE TABLE "e2ee_worker_keys" (
	"worker_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"key_id" text NOT NULL,
	"suite" integer NOT NULL,
	"encryption_public_key" bytea NOT NULL,
	"signing_public_key" bytea NOT NULL,
	"self_signature" bytea NOT NULL,
	"pairing_mac" bytea NOT NULL,
	"pairing_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2ee_worker_pairings" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"pairing_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"worker_id" text,
	"enrollment_id" text,
	"sealed_secret" bytea NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "e2ee_worker_pairings_target_check" CHECK ("worker_id" is not null or "enrollment_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "project_folders" (
	"project_id" text,
	"worker_id" text,
	"directory" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_folders_pkey" PRIMARY KEY("project_id","worker_id")
);
--> statement-breakpoint
CREATE TABLE "worker_chat_calls" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"user_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"directory" text NOT NULL,
	"tool" text NOT NULL,
	"tool_call_id" text NOT NULL,
	"stage" text NOT NULL,
	"task_id" text NOT NULL,
	"receipt_epoch" integer,
	"sealed_result" bytea,
	"completion_claim_id" text,
	"completion_revision" integer
);
--> statement-breakpoint
CREATE TABLE "worker_enrollments" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"name" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked" boolean DEFAULT false NOT NULL,
	"worker_id" text,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "worker_enrollments_completion_check" CHECK (("worker_id" is null) = ("request_id" is null))
);
--> statement-breakpoint
CREATE TABLE "worker_tasks" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"request_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"user_id" text NOT NULL,
	"tool_call_id" text NOT NULL,
	"status" text DEFAULT 'sent' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"claim_id" text,
	"key_id" text NOT NULL,
	"encapsulated" bytea NOT NULL,
	"request" bytea NOT NULL,
	"sealed_result" bytea,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"terminal_at" timestamp with time zone,
	CONSTRAINT "worker_tasks_status_check" CHECK ("status" in ('sent', 'processing', 'failed', 'success'))
);
--> statement-breakpoint
CREATE TABLE "workers" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"identity_epoch" integer DEFAULT 1 NOT NULL,
	"key_id" text NOT NULL,
	"public_key" text NOT NULL,
	"thumbprint" text NOT NULL,
	"temp_directory" text,
	"gateway_access" text DEFAULT 'off' NOT NULL,
	"gateway_telemetry" text DEFAULT 'workspace' NOT NULL,
	"gateway_key_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "workers_status_check" CHECK ("status" in ('active', 'revoked')),
	CONSTRAINT "workers_gateway_access_check" CHECK ("gateway_access" in ('off', 'pending', 'active')),
	CONSTRAINT "workers_gateway_telemetry_check" CHECK ("gateway_telemetry" in ('workspace', 'off'))
);
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "worker_id" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "worker_directory" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "worker_tools" text[];--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "worker_grant" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_worker_pairings_workspace_id_pairing_id_key" ON "e2ee_worker_pairings" ("workspace_id","pairing_id");--> statement-breakpoint
CREATE INDEX "e2ee_worker_pairings_expires_at_idx" ON "e2ee_worker_pairings" ("expires_at");--> statement-breakpoint
CREATE INDEX "project_folders_worker_id_idx" ON "project_folders" ("worker_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_folders_one_default" ON "project_folders" ("project_id") WHERE "is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "worker_chat_calls_chat_id_tool_call_id_stage_key" ON "worker_chat_calls" ("chat_id","tool_call_id","stage");--> statement-breakpoint
CREATE UNIQUE INDEX "worker_chat_calls_task_id_key" ON "worker_chat_calls" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "worker_enrollments_token_hash_key" ON "worker_enrollments" ("token_hash");--> statement-breakpoint
CREATE INDEX "worker_enrollments_workspace_id_idx" ON "worker_enrollments" ("workspace_id");--> statement-breakpoint
CREATE INDEX "worker_enrollments_expires_at_idx" ON "worker_enrollments" ("expires_at") WHERE "worker_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "worker_tasks_worker_id_request_id_key" ON "worker_tasks" ("worker_id","request_id");--> statement-breakpoint
CREATE INDEX "worker_tasks_worker_id_status_idx" ON "worker_tasks" ("worker_id","status","created_at");--> statement-breakpoint
CREATE INDEX "worker_tasks_terminal_at_idx" ON "worker_tasks" ("terminal_at") WHERE "terminal_at" is not null;--> statement-breakpoint
CREATE INDEX "workers_workspace_id_idx" ON "workers" ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workers_key_id_key" ON "workers" ("key_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workers_thumbprint_key" ON "workers" ("thumbprint");--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "e2ee_worker_keys" ADD CONSTRAINT "e2ee_worker_keys_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_worker_keys" ADD CONSTRAINT "e2ee_worker_keys_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_worker_pairings" ADD CONSTRAINT "e2ee_worker_pairings_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_worker_pairings" ADD CONSTRAINT "e2ee_worker_pairings_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_worker_pairings" ADD CONSTRAINT "e2ee_worker_pairings_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "e2ee_worker_pairings" ADD CONSTRAINT "e2ee_worker_pairings_enrollment_id_worker_enrollments_id_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "worker_enrollments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_folders" ADD CONSTRAINT "project_folders_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_folders" ADD CONSTRAINT "project_folders_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_chat_calls" ADD CONSTRAINT "worker_chat_calls_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_chat_calls" ADD CONSTRAINT "worker_chat_calls_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_chat_calls" ADD CONSTRAINT "worker_chat_calls_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_chat_calls" ADD CONSTRAINT "worker_chat_calls_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_enrollments" ADD CONSTRAINT "worker_enrollments_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_enrollments" ADD CONSTRAINT "worker_enrollments_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_tasks" ADD CONSTRAINT "worker_tasks_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_tasks" ADD CONSTRAINT "worker_tasks_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_tasks" ADD CONSTRAINT "worker_tasks_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_tasks" ADD CONSTRAINT "worker_tasks_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_gateway_key_id_api_keys_id_fkey" FOREIGN KEY ("gateway_key_id") REFERENCES "api_keys"("id") ON DELETE SET NULL;