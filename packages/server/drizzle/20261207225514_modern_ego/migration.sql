ALTER TABLE "chats" ADD COLUMN "worker_execution_target" text;--> statement-breakpoint
ALTER TABLE "acp_agents" ADD COLUMN "sandbox" jsonb;--> statement-breakpoint
ALTER TABLE "acp_sessions" ADD COLUMN "backend" text DEFAULT 'host' NOT NULL;--> statement-breakpoint
ALTER TABLE "worker_agents" ADD COLUMN "sandbox_available" boolean;--> statement-breakpoint
ALTER TABLE "worker_agents" ADD COLUMN "sandbox_reason" text;--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_worker_execution_target_check" CHECK ("worker_execution_target" is null or "worker_execution_target" in ('host', 'sandbox'));--> statement-breakpoint
ALTER TABLE "acp_sessions" ADD CONSTRAINT "acp_sessions_backend_check" CHECK ("backend" in ('host', 'sandbox'));--> statement-breakpoint
ALTER TABLE "worker_agents" ADD CONSTRAINT "worker_agents_sandbox_reason_check" CHECK ("sandbox_reason" is null or "sandbox_reason" in ('sandbox_unavailable', 'sandbox_too_old', 'sandbox_create_failed', 'sandbox_command_missing', 'sandbox_binding_unavailable', 'sandbox_kit_unconfigured'));