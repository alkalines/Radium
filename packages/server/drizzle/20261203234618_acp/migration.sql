CREATE TABLE "acp_agent_sessions" (
	"worker_id" text,
	"agent_id" text,
	"session_id" text,
	"workspace_id" text NOT NULL,
	"cwd" text NOT NULL,
	"sealed_title" bytea,
	"sealed_title_epoch" integer,
	"title_tag" text,
	"updated_at" timestamp with time zone NOT NULL,
	"chat_id" text,
	CONSTRAINT "acp_agent_sessions_pkey" PRIMARY KEY("worker_id","agent_id","session_id"),
	CONSTRAINT "acp_agent_sessions_sealed_title_check" CHECK (("sealed_title" is null) = ("sealed_title_epoch" is null))
);
--> statement-breakpoint
CREATE TABLE "acp_agents" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"name" text NOT NULL,
	"command" text NOT NULL,
	"args" text[] NOT NULL,
	"env" jsonb NOT NULL,
	"gateway" jsonb,
	"enabled" boolean NOT NULL,
	"source" text NOT NULL,
	"icon" text,
	"version" text,
	"authorization_issued_at" bigint NOT NULL,
	"authorization_signer_key_id" text NOT NULL,
	"authorization_signature" bytea NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "acp_agents_source_check" CHECK ("source" in ('registry', 'custom'))
);
--> statement-breakpoint
CREATE TABLE "acp_commands" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"chat_id" text,
	"kind" text NOT NULL,
	"agent_id" text,
	"client_id" text NOT NULL,
	"payload" bytea,
	"signature" bytea,
	"signer_key_id" text NOT NULL,
	"target" jsonb,
	"fork_target_chat_id" text,
	"by_user_id" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "acp_commands_status_check" CHECK ("status" in ('pending', 'claimed', 'done', 'failed')),
	CONSTRAINT "acp_commands_payload_check" CHECK (("payload" is null) = ("status" <> 'pending') and ("payload" is null) = ("signature" is null))
);
--> statement-breakpoint
CREATE TABLE "acp_interactions" (
	"id" text PRIMARY KEY,
	"chat_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"request_key" text NOT NULL,
	"kind" text NOT NULL,
	"sealed_request" bytea NOT NULL,
	"sealed_request_epoch" integer NOT NULL,
	"request_signature" bytea NOT NULL,
	"status" text NOT NULL,
	"sealed_answer" bytea,
	"answer_signature" bytea,
	"answer_signer_key_id" text,
	"answered_by" text,
	"answered_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "acp_interactions_status_check" CHECK ("status" in ('pending', 'answered', 'resolved', 'cancelled')),
	CONSTRAINT "acp_interactions_answer_check" CHECK (("sealed_answer" is null) = ("answer_signature" is null) and ("sealed_answer" is null) = ("answer_signer_key_id" is null))
);
--> statement-breakpoint
CREATE TABLE "acp_sessions" (
	"chat_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"profile" text NOT NULL,
	"agent_version" text NOT NULL,
	"cwd" text NOT NULL,
	"session_id" text,
	"status" text NOT NULL,
	"epoch" integer DEFAULT 0 NOT NULL,
	"stream_capsule" bytea,
	"stream_capsule_chat_epoch" integer,
	"stream_signature" bytea,
	"stop_reason" text,
	"sealed_error" bytea,
	"sealed_error_epoch" integer,
	"usage" jsonb,
	"turn_usage" jsonb,
	"history" text DEFAULT 'none' NOT NULL,
	"turn_by" text,
	"user_titled" boolean DEFAULT false NOT NULL,
	"binding_version" integer,
	"binding_scope" text,
	"binding_members" text[],
	"binding_signer_key_id" text,
	"binding_signature" bytea,
	"session_proof_kind" text,
	"session_proof_signer_key_id" text,
	"session_proof_signature" bytea,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "acp_sessions_status_check" CHECK ("status" in ('starting', 'idle', 'running', 'awaiting', 'failed', 'ended')),
	CONSTRAINT "acp_sessions_profile_check" CHECK ("profile" in ('native', 'gateway')),
	CONSTRAINT "acp_sessions_binding_check" CHECK (("binding_version" is null) = ("binding_signature" is null) and ("binding_version" is null) = ("binding_scope" is null)),
	CONSTRAINT "acp_sessions_sealed_error_check" CHECK (("sealed_error" is null) = ("sealed_error_epoch" is null)),
	CONSTRAINT "acp_sessions_stream_check" CHECK (("stream_capsule" is null) = ("stream_signature" is null) and ("stream_capsule" is null) = ("stream_capsule_chat_epoch" is null)),
	CONSTRAINT "acp_sessions_session_proof_check" CHECK (("session_proof_kind" is null) = ("session_proof_signature" is null) and ("session_proof_kind" = 'import') = ("session_proof_signer_key_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "worker_agents" (
	"worker_id" text,
	"agent_id" text,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"icon" text,
	"source" text NOT NULL,
	"status" text NOT NULL,
	"capabilities" jsonb NOT NULL,
	"auth_methods" jsonb NOT NULL,
	"defaults" jsonb,
	"sessions_sync" jsonb,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "worker_agents_pkey" PRIMARY KEY("worker_id","agent_id"),
	CONSTRAINT "worker_agents_status_check" CHECK ("status" in ('ready', 'needs_auth', 'unavailable', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "acp_model_prices" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"agent_key" text NOT NULL,
	"model" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"queued" boolean NOT NULL,
	"checked_at" timestamp with time zone,
	"match" jsonb
);
--> statement-breakpoint
CREATE TABLE "acp_usage" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"command_id" text NOT NULL,
	"user_id" text,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"stop_reason" text,
	"model" jsonb,
	"tokens" jsonb,
	"agent_cost" jsonb,
	"pricing" jsonb NOT NULL,
	"pricing_status" text NOT NULL,
	"cost" double precision,
	"price_key" text
);
--> statement-breakpoint
CREATE TABLE "local_usage" (
	"worker_id" text,
	"agent" text,
	"session_id" text,
	"day" text,
	"workspace_id" text NOT NULL,
	"synced_at" timestamp with time zone NOT NULL,
	"last_activity" timestamp with time zone NOT NULL,
	"total_tokens" double precision NOT NULL,
	"models" jsonb NOT NULL,
	"price_key" text,
	CONSTRAINT "local_usage_pkey" PRIMARY KEY("worker_id","session_id","day","agent")
);
--> statement-breakpoint
CREATE TABLE "local_usage_syncs" (
	"worker_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"synced_through" text,
	"last_sync_at" timestamp with time zone NOT NULL,
	"error" text
);
--> statement-breakpoint
CREATE INDEX "acp_agent_sessions_workspace_id_agent_id_updated_at_idx" ON "acp_agent_sessions" ("workspace_id","agent_id","updated_at" DESC NULLS LAST,"session_id");--> statement-breakpoint
CREATE INDEX "acp_agent_sessions_unopened_idx" ON "acp_agent_sessions" ("workspace_id","updated_at" DESC NULLS LAST,"worker_id","agent_id","session_id") WHERE "chat_id" is null;--> statement-breakpoint
CREATE INDEX "acp_agent_sessions_unopened_cwd_idx" ON "acp_agent_sessions" ("worker_id","cwd","updated_at" DESC NULLS LAST) WHERE "chat_id" is null;--> statement-breakpoint
CREATE INDEX "acp_agent_sessions_chat_id_idx" ON "acp_agent_sessions" ("chat_id") WHERE "chat_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "acp_agents_workspace_id_agent_id_key" ON "acp_agents" ("workspace_id","agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "acp_commands_worker_id_client_id_key" ON "acp_commands" ("worker_id","client_id");--> statement-breakpoint
CREATE INDEX "acp_commands_worker_id_status_idx" ON "acp_commands" ("worker_id","status","created_at");--> statement-breakpoint
CREATE INDEX "acp_commands_chat_id_status_idx" ON "acp_commands" ("chat_id","status");--> statement-breakpoint
CREATE INDEX "acp_commands_status_finished_at_idx" ON "acp_commands" ("status","finished_at");--> statement-breakpoint
CREATE UNIQUE INDEX "acp_interactions_chat_id_request_key_key" ON "acp_interactions" ("chat_id","request_key");--> statement-breakpoint
CREATE INDEX "acp_interactions_chat_id_status_idx" ON "acp_interactions" ("chat_id","status");--> statement-breakpoint
CREATE INDEX "acp_interactions_worker_id_status_idx" ON "acp_interactions" ("worker_id","status");--> statement-breakpoint
CREATE INDEX "acp_interactions_status_resolved_at_idx" ON "acp_interactions" ("status","resolved_at");--> statement-breakpoint
CREATE INDEX "acp_sessions_worker_id_status_idx" ON "acp_sessions" ("worker_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "acp_sessions_worker_id_agent_id_session_id_key" ON "acp_sessions" ("worker_id","agent_id","session_id") WHERE "session_id" is not null;--> statement-breakpoint
CREATE INDEX "acp_sessions_workspace_id_session_id_idx" ON "acp_sessions" ("workspace_id","session_id") WHERE "session_id" is not null;--> statement-breakpoint
CREATE INDEX "worker_agents_workspace_id_agent_id_idx" ON "worker_agents" ("workspace_id","agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "acp_model_prices_workspace_id_agent_key_model_key" ON "acp_model_prices" ("workspace_id","agent_key","model");--> statement-breakpoint
CREATE INDEX "acp_model_prices_queued_idx" ON "acp_model_prices" ("id") WHERE "queued";--> statement-breakpoint
CREATE UNIQUE INDEX "acp_usage_chat_id_command_id_key" ON "acp_usage" ("chat_id","command_id");--> statement-breakpoint
CREATE INDEX "acp_usage_workspace_id_ended_at_idx" ON "acp_usage" ("workspace_id","ended_at");--> statement-breakpoint
CREATE INDEX "acp_usage_pending_idx" ON "acp_usage" ("price_key") WHERE "pricing_status" = 'pending';--> statement-breakpoint
CREATE INDEX "local_usage_workspace_id_day_idx" ON "local_usage" ("workspace_id","day");--> statement-breakpoint
CREATE INDEX "local_usage_price_key_idx" ON "local_usage" ("price_key") WHERE "price_key" is not null;--> statement-breakpoint
CREATE INDEX "local_usage_syncs_workspace_id_idx" ON "local_usage_syncs" ("workspace_id");--> statement-breakpoint
ALTER TABLE "acp_agent_sessions" ADD CONSTRAINT "acp_agent_sessions_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_agent_sessions" ADD CONSTRAINT "acp_agent_sessions_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_agent_sessions" ADD CONSTRAINT "acp_agent_sessions_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "acp_agents" ADD CONSTRAINT "acp_agents_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_commands" ADD CONSTRAINT "acp_commands_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_commands" ADD CONSTRAINT "acp_commands_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_commands" ADD CONSTRAINT "acp_commands_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_commands" ADD CONSTRAINT "acp_commands_fork_target_chat_id_chats_id_fkey" FOREIGN KEY ("fork_target_chat_id") REFERENCES "chats"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "acp_commands" ADD CONSTRAINT "acp_commands_by_user_id_user_id_fkey" FOREIGN KEY ("by_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_interactions" ADD CONSTRAINT "acp_interactions_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_interactions" ADD CONSTRAINT "acp_interactions_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_interactions" ADD CONSTRAINT "acp_interactions_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_interactions" ADD CONSTRAINT "acp_interactions_answered_by_user_id_fkey" FOREIGN KEY ("answered_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "acp_sessions" ADD CONSTRAINT "acp_sessions_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_sessions" ADD CONSTRAINT "acp_sessions_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_sessions" ADD CONSTRAINT "acp_sessions_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_sessions" ADD CONSTRAINT "acp_sessions_turn_by_user_id_fkey" FOREIGN KEY ("turn_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "worker_agents" ADD CONSTRAINT "worker_agents_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_agents" ADD CONSTRAINT "worker_agents_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_model_prices" ADD CONSTRAINT "acp_model_prices_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_usage" ADD CONSTRAINT "acp_usage_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_usage" ADD CONSTRAINT "acp_usage_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "acp_usage" ADD CONSTRAINT "acp_usage_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "local_usage" ADD CONSTRAINT "local_usage_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_usage" ADD CONSTRAINT "local_usage_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_usage_syncs" ADD CONSTRAINT "local_usage_syncs_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_usage_syncs" ADD CONSTRAINT "local_usage_syncs_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;