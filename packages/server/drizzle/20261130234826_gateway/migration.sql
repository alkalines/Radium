CREATE TABLE "api_keys" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"hash" text NOT NULL CONSTRAINT "api_keys_hash_key" UNIQUE,
	"preview" text,
	"revoked_at" timestamp with time zone,
	"worker_id" text,
	"telemetry" text DEFAULT 'workspace' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_telemetry_check" CHECK ("telemetry" in ('workspace', 'off'))
);
--> statement-breakpoint
CREATE TABLE "authors" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL CONSTRAINT "authors_slug_key" UNIQUE,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_completions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"api_key_id" text,
	"chat_id" text,
	"user_id" text,
	"client_session" text,
	"provider" text NOT NULL,
	"credential_id" text,
	"model_id" text NOT NULL,
	"streamed" boolean NOT NULL,
	"canceled" boolean NOT NULL,
	"requested_service_tier" text,
	"inference_mode" text,
	"quote_source" text,
	"quote" jsonb,
	"gen_id" text NOT NULL,
	"provider_gen_id" text NOT NULL,
	"prompt_tokens" integer NOT NULL,
	"completion_tokens" integer NOT NULL,
	"reasoning_tokens" integer,
	"cached_tokens" integer,
	"written_cache_tokens" integer,
	"written_cache_tokens_1h" integer,
	"ttft_ms" double precision NOT NULL,
	"gen_time_ms" double precision NOT NULL,
	"finish_reason" text NOT NULL,
	"served_service_tier" text,
	"served_quote" jsonb,
	"prompt_cost" double precision,
	"completion_cost" double precision,
	"cache_read_cost" double precision,
	"cache_write_cost" double precision,
	"cache_write_1h_cost" double precision,
	"estimated_cost" double precision,
	"reported_cost" double precision,
	"upstream_inference_cost" double precision,
	"cost" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "credential_limits" (
	"credential_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"meters" jsonb DEFAULT '[]' NOT NULL,
	"plan" text,
	"updated_at" timestamp with time zone NOT NULL,
	"passive_at" timestamp with time zone,
	"polled_at" timestamp with time zone,
	"poll_attempt_at" timestamp with time zone,
	"next_poll_at" timestamp with time zone,
	"poll_error" jsonb,
	"poll_failures" integer DEFAULT 0 NOT NULL,
	"alerts" jsonb DEFAULT '[]' NOT NULL,
	"expired_at" timestamp with time zone,
	"budget_resets_at" timestamp with time zone,
	"budget_pending_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "limit_events" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"provider" text NOT NULL,
	"provider_name" text NOT NULL,
	"credential_id" text,
	"credential_name" text NOT NULL,
	"meter" jsonb,
	"previous" jsonb,
	"threshold" double precision,
	"status" integer,
	"message" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"settings" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "limit_events_kind_check" CHECK ("kind" in ('limit_low', 'limit_critical', 'limit_exhausted', 'limit_reset', 'credential_expired', 'credential_restored', 'poll_failed'))
);
--> statement-breakpoint
CREATE TABLE "models" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL CONSTRAINT "models_slug_key" UNIQUE,
	"name" text NOT NULL,
	"author_id" text NOT NULL,
	"launch_date" timestamp with time zone NOT NULL,
	"type" text NOT NULL,
	"description" text NOT NULL,
	"warning" text,
	"model_weights" text,
	"reasoning" boolean NOT NULL,
	"features" jsonb NOT NULL,
	"architecture" jsonb NOT NULL,
	"default_parameters" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "models_type_check" CHECK ("type" in ('chat', 'embedding', 'image-generation'))
);
--> statement-breakpoint
CREATE TABLE "workspace_credentials" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"preview" jsonb NOT NULL,
	"label" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"secret_name" text NOT NULL,
	"account" text,
	"priority" integer DEFAULT 0 NOT NULL,
	"weight" integer DEFAULT 1 NOT NULL,
	"budget" jsonb,
	"limit_key_preview" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_providers" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"slug" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"snapshot" jsonb NOT NULL,
	"routing" jsonb,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_providers_workspace_id_slug_key" UNIQUE("workspace_id","slug"),
	CONSTRAINT "workspace_providers_snapshot_slug_check" CHECK ("snapshot"->>'slug' = "slug")
);
--> statement-breakpoint
CREATE INDEX "api_keys_workspace_id_idx" ON "api_keys" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_completions_workspace_id_created_at_idx" ON "chat_completions" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_completions_credential_id_created_at_idx" ON "chat_completions" ("credential_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_completions_chat_id_idx" ON "chat_completions" ("chat_id") WHERE "chat_id" is not null;--> statement-breakpoint
CREATE INDEX "chat_completions_client_session_idx" ON "chat_completions" ("workspace_id","client_session") WHERE "client_session" is not null;--> statement-breakpoint
CREATE INDEX "credential_limits_workspace_id_idx" ON "credential_limits" ("workspace_id");--> statement-breakpoint
CREATE INDEX "credential_limits_next_poll_at_idx" ON "credential_limits" ("next_poll_at") WHERE "next_poll_at" is not null;--> statement-breakpoint
CREATE INDEX "credential_limits_budget_resets_at_idx" ON "credential_limits" ("budget_resets_at") WHERE "budget_resets_at" is not null;--> statement-breakpoint
CREATE INDEX "limit_events_workspace_id_occurred_at_idx" ON "limit_events" ("workspace_id","occurred_at");--> statement-breakpoint
CREATE INDEX "limit_events_occurred_at_idx" ON "limit_events" ("occurred_at");--> statement-breakpoint
CREATE INDEX "workspace_credentials_pool_idx" ON "workspace_credentials" ("workspace_id","provider","created_at");--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_completions" ADD CONSTRAINT "chat_completions_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_completions" ADD CONSTRAINT "chat_completions_api_key_id_api_keys_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_keys"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chat_completions" ADD CONSTRAINT "chat_completions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chat_completions" ADD CONSTRAINT "chat_completions_credential_id_workspace_credentials_id_fkey" FOREIGN KEY ("credential_id") REFERENCES "workspace_credentials"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chat_completions" ADD CONSTRAINT "chat_completions_model_id_models_id_fkey" FOREIGN KEY ("model_id") REFERENCES "models"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "credential_limits" ADD CONSTRAINT "credential_limits_credential_id_workspace_credentials_id_fkey" FOREIGN KEY ("credential_id") REFERENCES "workspace_credentials"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "credential_limits" ADD CONSTRAINT "credential_limits_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "limit_events" ADD CONSTRAINT "limit_events_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "limit_events" ADD CONSTRAINT "limit_events_credential_id_workspace_credentials_id_fkey" FOREIGN KEY ("credential_id") REFERENCES "workspace_credentials"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_author_id_authors_id_fkey" FOREIGN KEY ("author_id") REFERENCES "authors"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workspace_credentials" ADD CONSTRAINT "workspace_credentials_provider_fkey" FOREIGN KEY ("workspace_id","provider") REFERENCES "workspace_providers"("workspace_id","slug") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_providers" ADD CONSTRAINT "workspace_providers_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;