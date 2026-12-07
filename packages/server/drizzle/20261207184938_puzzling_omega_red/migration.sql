CREATE TABLE "local_ai_commands" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"kind" text NOT NULL,
	"engine" text,
	"client_id" text NOT NULL,
	"payload" bytea,
	"signature" bytea,
	"signer_key_id" text NOT NULL,
	"status" text NOT NULL,
	"error_code" text,
	"by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "local_ai_commands_kind_check" CHECK ("kind" in ('pull', 'load', 'unload', 'remove', 'start', 'stop', 'retune', 'configure', 'relocate', 'resolve', 'preflight')),
	CONSTRAINT "local_ai_commands_engine_check" CHECK ("engine" is null or "engine" in ('docker-model-runner', 'vllm-docker', 'ollama', 'hipfire', 'custom-image')),
	CONSTRAINT "local_ai_commands_status_check" CHECK ("status" in ('pending', 'claimed', 'done', 'failed')),
	CONSTRAINT "local_ai_commands_error_code_check" CHECK ("error_code" is null or "error_code" in ('LOCAL_AI_UNSIGNED', 'LOCAL_AI_FORBIDDEN', 'LOCAL_AI_EXPIRED', 'LOCAL_AI_REPLAYED', 'LOCAL_AI_FAILED', 'LOCAL_AI_ENGINE_UNAVAILABLE', 'LOCAL_AI_UNSUPPORTED', 'LOCAL_AI_VARIANT_MISSING', 'LOCAL_AI_DOWNLOAD_FAILED', 'LOCAL_AI_DISK_FULL', 'LOCAL_AI_GATED')),
	CONSTRAINT "local_ai_commands_payload_check" CHECK (("payload" is null) = ("status" <> 'pending') and ("payload" is null) = ("signature" is null))
);
--> statement-breakpoint
CREATE TABLE "local_ai_states" (
	"worker_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"report" jsonb NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "local_ai_tuning_profiles" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"engine" text NOT NULL,
	"model_id" text DEFAULT '' NOT NULL,
	"profile" jsonb NOT NULL,
	"updated_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "local_ai_tuning_profiles_engine_check" CHECK ("engine" in ('docker-model-runner', 'vllm-docker', 'ollama', 'hipfire', 'custom-image'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "local_ai_commands_worker_id_client_id_key" ON "local_ai_commands" ("worker_id","client_id");--> statement-breakpoint
CREATE INDEX "local_ai_commands_worker_id_status_idx" ON "local_ai_commands" ("worker_id","status","created_at");--> statement-breakpoint
CREATE INDEX "local_ai_commands_status_finished_at_idx" ON "local_ai_commands" ("status","finished_at");--> statement-breakpoint
CREATE INDEX "local_ai_states_workspace_id_idx" ON "local_ai_states" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "local_ai_tuning_profiles_worker_engine_model_key" ON "local_ai_tuning_profiles" ("worker_id","engine","model_id");--> statement-breakpoint
ALTER TABLE "local_ai_commands" ADD CONSTRAINT "local_ai_commands_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_ai_commands" ADD CONSTRAINT "local_ai_commands_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_ai_commands" ADD CONSTRAINT "local_ai_commands_by_user_id_user_id_fkey" FOREIGN KEY ("by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "local_ai_states" ADD CONSTRAINT "local_ai_states_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_ai_states" ADD CONSTRAINT "local_ai_states_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_ai_tuning_profiles" ADD CONSTRAINT "local_ai_tuning_profiles_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_ai_tuning_profiles" ADD CONSTRAINT "local_ai_tuning_profiles_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "local_ai_tuning_profiles" ADD CONSTRAINT "local_ai_tuning_profiles_updated_by_user_id_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;