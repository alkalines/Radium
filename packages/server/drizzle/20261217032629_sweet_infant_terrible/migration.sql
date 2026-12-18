CREATE TABLE "workspace_skill_states" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"scope" text NOT NULL,
	"name" text NOT NULL,
	"worker_id" text,
	"enabled" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_user_id" text,
	CONSTRAINT "workspace_skill_states_scope_check" CHECK ("scope" in ('user','project') or ("scope" = 'system' and "worker_id" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_skill_states_global_key" ON "workspace_skill_states" ("workspace_id","scope","name") WHERE "worker_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_skill_states_worker_key" ON "workspace_skill_states" ("workspace_id","scope","name","worker_id") WHERE "worker_id" is not null;--> statement-breakpoint
ALTER TABLE "workspace_skill_states" ADD CONSTRAINT "workspace_skill_states_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_skill_states" ADD CONSTRAINT "workspace_skill_states_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_skill_states" ADD CONSTRAINT "workspace_skill_states_updated_by_user_id_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;