CREATE TABLE "provider_model_sync" (
	"workspace_id" text,
	"slug" text,
	"last_synced_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"next_sync_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" jsonb,
	"failures" integer DEFAULT 0 NOT NULL,
	"assigned" integer DEFAULT 0 NOT NULL,
	"suppressed_ids" jsonb DEFAULT '[]' NOT NULL,
	"last_listing" jsonb DEFAULT '[]' NOT NULL,
	CONSTRAINT "provider_model_sync_pkey" PRIMARY KEY("workspace_id","slug")
);
--> statement-breakpoint
CREATE TABLE "workspace_models" (
	"workspace_id" text,
	"model_slug" text,
	CONSTRAINT "workspace_models_pkey" PRIMARY KEY("workspace_id","model_slug")
);
--> statement-breakpoint
CREATE INDEX "provider_model_sync_due" ON "provider_model_sync" ("next_sync_at");--> statement-breakpoint
ALTER TABLE "provider_model_sync" ADD CONSTRAINT "provider_model_sync_An8LL3kCMC0o_fkey" FOREIGN KEY ("workspace_id","slug") REFERENCES "workspace_providers"("workspace_id","slug") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_models" ADD CONSTRAINT "workspace_models_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_models" ADD CONSTRAINT "workspace_models_model_slug_models_slug_fkey" FOREIGN KEY ("model_slug") REFERENCES "models"("slug");