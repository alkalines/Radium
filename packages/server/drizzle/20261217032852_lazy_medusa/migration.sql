CREATE TABLE "worker_skill_tasks" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"user_id" text NOT NULL,
	"request_id" text NOT NULL,
	"status" text DEFAULT 'sent' NOT NULL,
	"claim_id" text,
	"key_id" text NOT NULL,
	"encapsulated" bytea NOT NULL,
	"request" bytea NOT NULL,
	"sealed_result" bytea,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"terminal_at" timestamp with time zone,
	CONSTRAINT "worker_skill_tasks_status_check" CHECK ("status" in ('sent','processing','failed','success'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "worker_skill_tasks_request_key" ON "worker_skill_tasks" ("worker_id","request_id");--> statement-breakpoint
CREATE INDEX "worker_skill_tasks_pending_idx" ON "worker_skill_tasks" ("worker_id","status","created_at");--> statement-breakpoint
CREATE INDEX "worker_skill_tasks_expiry_idx" ON "worker_skill_tasks" ("expires_at");--> statement-breakpoint
ALTER TABLE "worker_skill_tasks" ADD CONSTRAINT "worker_skill_tasks_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_skill_tasks" ADD CONSTRAINT "worker_skill_tasks_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_skill_tasks" ADD CONSTRAINT "worker_skill_tasks_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;