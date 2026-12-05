CREATE TABLE "telemetry_blobs" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"hash" text NOT NULL,
	"kind" text NOT NULL,
	"size" integer NOT NULL,
	"sealed_epoch" integer,
	"sealed_request_id" text,
	"sealed_capsule" bytea,
	"sealed_envelope" bytea,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telemetry_blobs_kind_check" CHECK ("kind" in ('message', 'system', 'tool', 'toolset', 'params', 'headers')),
	CONSTRAINT "telemetry_blobs_sealed_check" CHECK (("sealed_epoch" is null) = ("sealed_capsule" is null) and ("sealed_epoch" is null) = ("sealed_envelope" is null) and ("sealed_epoch" is null) = ("sealed_request_id" is null))
);
--> statement-breakpoint
CREATE TABLE "telemetry_destinations" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"endpoint" text NOT NULL,
	"has_headers" boolean DEFAULT false NOT NULL,
	"enabled" boolean NOT NULL,
	"privacy_mode" boolean NOT NULL,
	"sampling_rate" double precision NOT NULL,
	"include_api_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"exclude_api_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"last_delivery_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telemetry_destinations_kind_check" CHECK ("kind" in ('otlp', 'webhook')),
	CONSTRAINT "telemetry_destinations_sampling_rate_check" CHECK ("sampling_rate" >= 0 and "sampling_rate" <= 1)
);
--> statement-breakpoint
CREATE TABLE "telemetry_nodes" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"hash" text NOT NULL,
	"parent_id" text,
	"blob_id" text NOT NULL,
	"depth" integer NOT NULL,
	"origin" text NOT NULL,
	CONSTRAINT "telemetry_nodes_origin_check" CHECK ("origin" in ('input', 'output'))
);
--> statement-breakpoint
CREATE TABLE "telemetry_requests" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"request_id" text NOT NULL,
	"source" text NOT NULL,
	"api_key_id" text,
	"user_id" text,
	"chat_id" text,
	"session_id" text,
	"model" text NOT NULL,
	"provider" text,
	"credential_id" text,
	"stream" boolean NOT NULL,
	"status" text NOT NULL,
	"canceled" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"duration_ms" double precision NOT NULL,
	"ttft_ms" double precision,
	"generation_ms" double precision,
	"finish_reason" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"total_tokens" integer,
	"reasoning_tokens" integer,
	"cache_read_tokens" integer,
	"cache_write_tokens" integer,
	"cache_write_1h_tokens" integer,
	"requested_service_tier" text,
	"served_service_tier" text,
	"estimated_cost" double precision,
	"reported_cost" double precision,
	"upstream_inference_cost" double precision,
	"provider_generation_id" text,
	"sealed_error_epoch" integer,
	"sealed_error_capsule" bytea,
	"sealed_error_envelope" bytea,
	"attempts" jsonb NOT NULL,
	"input_node_id" text,
	"output_node_id" text,
	"system_blob_id" text,
	"toolset_blob_id" text,
	"params_blob_id" text,
	"headers_blob_id" text,
	"records_inputs" boolean NOT NULL,
	"records_outputs" boolean NOT NULL,
	"lineage_kind" text NOT NULL,
	"lineage_request_id" text,
	"lineage_depth" integer,
	"changes" jsonb,
	CONSTRAINT "telemetry_requests_source_check" CHECK ("source" in ('chatroom', 'gateway')),
	CONSTRAINT "telemetry_requests_status_check" CHECK ("status" in ('ok', 'error', 'aborted')),
	CONSTRAINT "telemetry_requests_lineage_kind_check" CHECK ("lineage_kind" in ('root', 'continue', 'retry', 'rewrite', 'branch', 'compacted')),
	CONSTRAINT "telemetry_requests_sealed_error_check" CHECK (("sealed_error_epoch" is null) = ("sealed_error_capsule" is null) and ("sealed_error_epoch" is null) = ("sealed_error_envelope" is null)),
	CONSTRAINT "telemetry_requests_chatroom_check" CHECK ("source" = 'gateway' or "chat_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "telemetry_sessions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"parent_key" text,
	"chat_id" text,
	"started_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telemetry_toolset_tools" (
	"toolset_id" text,
	"position" integer,
	"tool_id" text NOT NULL,
	CONSTRAINT "telemetry_toolset_tools_pkey" PRIMARY KEY("toolset_id","position")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"workspace_id" text,
	"kind" text NOT NULL,
	"chat_id" text,
	"sealed_key_id" text,
	"sealed_box" bytea,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seen_at" timestamp with time zone,
	"pushed_at" timestamp with time zone,
	"push_devices" integer,
	"push_delivered" integer,
	CONSTRAINT "notifications_kind_check" CHECK (kind in ('session_finished', 'session_approval', 'session_question', 'session_failed', 'limit_low', 'limit_critical', 'limit_exhausted', 'limit_reset', 'credential_expired', 'credential_restored', 'poll_failed')),
	CONSTRAINT "notifications_sealed_check" CHECK (("sealed_key_id" is null) = ("sealed_box" is null))
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"endpoint" text NOT NULL CONSTRAINT "push_subscriptions_endpoint_key" UNIQUE,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_delivered_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "notifications" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "telemetry_blobs_workspace_id_hash_key" ON "telemetry_blobs" ("workspace_id","hash");--> statement-breakpoint
CREATE INDEX "telemetry_destinations_workspace_id_idx" ON "telemetry_destinations" ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "telemetry_nodes_workspace_id_hash_key" ON "telemetry_nodes" ("workspace_id","hash");--> statement-breakpoint
CREATE INDEX "telemetry_nodes_parent_id_idx" ON "telemetry_nodes" ("parent_id") WHERE "parent_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_nodes_blob_id_idx" ON "telemetry_nodes" ("blob_id");--> statement-breakpoint
CREATE UNIQUE INDEX "telemetry_requests_workspace_id_request_id_key" ON "telemetry_requests" ("workspace_id","request_id");--> statement-breakpoint
CREATE INDEX "telemetry_requests_workspace_id_started_at_idx" ON "telemetry_requests" ("workspace_id","started_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "telemetry_requests_session_id_started_at_idx" ON "telemetry_requests" ("session_id","started_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "session_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_requests_chat_id_idx" ON "telemetry_requests" ("chat_id") WHERE "chat_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_requests_input_node_id_idx" ON "telemetry_requests" ("input_node_id") WHERE "input_node_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_requests_output_node_id_idx" ON "telemetry_requests" ("output_node_id") WHERE "output_node_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_requests_system_blob_id_idx" ON "telemetry_requests" ("system_blob_id") WHERE "system_blob_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_requests_toolset_blob_id_idx" ON "telemetry_requests" ("toolset_blob_id") WHERE "toolset_blob_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_requests_params_blob_id_idx" ON "telemetry_requests" ("params_blob_id") WHERE "params_blob_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_requests_headers_blob_id_idx" ON "telemetry_requests" ("headers_blob_id") WHERE "headers_blob_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "telemetry_sessions_workspace_id_key_key" ON "telemetry_sessions" ("workspace_id","key");--> statement-breakpoint
CREATE INDEX "telemetry_sessions_workspace_id_started_at_idx" ON "telemetry_sessions" ("workspace_id","started_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "telemetry_sessions_workspace_id_parent_key_idx" ON "telemetry_sessions" ("workspace_id","parent_key") WHERE "parent_key" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_sessions_chat_id_idx" ON "telemetry_sessions" ("chat_id") WHERE "chat_id" is not null;--> statement-breakpoint
CREATE INDEX "telemetry_toolset_tools_tool_id_idx" ON "telemetry_toolset_tools" ("tool_id");--> statement-breakpoint
CREATE INDEX "notifications_user_id_created_at_idx" ON "notifications" ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "notifications_created_at_idx" ON "notifications" ("created_at");--> statement-breakpoint
CREATE INDEX "notifications_chat_id_idx" ON "notifications" ("chat_id") WHERE "chat_id" is not null;--> statement-breakpoint
CREATE INDEX "notifications_workspace_id_idx" ON "notifications" ("workspace_id") WHERE "workspace_id" is not null;--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_id_created_at_idx" ON "push_subscriptions" ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "telemetry_blobs" ADD CONSTRAINT "telemetry_blobs_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "telemetry_destinations" ADD CONSTRAINT "telemetry_destinations_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "telemetry_nodes" ADD CONSTRAINT "telemetry_nodes_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "telemetry_nodes" ADD CONSTRAINT "telemetry_nodes_parent_id_telemetry_nodes_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "telemetry_nodes"("id");--> statement-breakpoint
ALTER TABLE "telemetry_nodes" ADD CONSTRAINT "telemetry_nodes_blob_id_telemetry_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "telemetry_blobs"("id");--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_api_key_id_api_keys_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_keys"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_session_id_telemetry_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "telemetry_sessions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_input_node_id_telemetry_nodes_id_fkey" FOREIGN KEY ("input_node_id") REFERENCES "telemetry_nodes"("id");--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_output_node_id_telemetry_nodes_id_fkey" FOREIGN KEY ("output_node_id") REFERENCES "telemetry_nodes"("id");--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_system_blob_id_telemetry_blobs_id_fkey" FOREIGN KEY ("system_blob_id") REFERENCES "telemetry_blobs"("id");--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_toolset_blob_id_telemetry_blobs_id_fkey" FOREIGN KEY ("toolset_blob_id") REFERENCES "telemetry_blobs"("id");--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_params_blob_id_telemetry_blobs_id_fkey" FOREIGN KEY ("params_blob_id") REFERENCES "telemetry_blobs"("id");--> statement-breakpoint
ALTER TABLE "telemetry_requests" ADD CONSTRAINT "telemetry_requests_headers_blob_id_telemetry_blobs_id_fkey" FOREIGN KEY ("headers_blob_id") REFERENCES "telemetry_blobs"("id");--> statement-breakpoint
ALTER TABLE "telemetry_sessions" ADD CONSTRAINT "telemetry_sessions_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "telemetry_sessions" ADD CONSTRAINT "telemetry_sessions_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "telemetry_toolset_tools" ADD CONSTRAINT "telemetry_toolset_tools_toolset_id_telemetry_blobs_id_fkey" FOREIGN KEY ("toolset_id") REFERENCES "telemetry_blobs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "telemetry_toolset_tools" ADD CONSTRAINT "telemetry_toolset_tools_tool_id_telemetry_blobs_id_fkey" FOREIGN KEY ("tool_id") REFERENCES "telemetry_blobs"("id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;