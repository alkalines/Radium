CREATE TABLE "worker_metric_samples" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "worker_metric_samples_worker_id_observed_at_idx" ON "worker_metric_samples" ("worker_id","observed_at");--> statement-breakpoint
CREATE INDEX "worker_metric_samples_workspace_id_idx" ON "worker_metric_samples" ("workspace_id");--> statement-breakpoint
ALTER TABLE "worker_metric_samples" ADD CONSTRAINT "worker_metric_samples_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "worker_metric_samples" ADD CONSTRAINT "worker_metric_samples_worker_id_workers_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE;