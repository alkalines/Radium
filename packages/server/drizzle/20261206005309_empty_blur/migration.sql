CREATE TABLE "e2ee_legacy_custody" (
	"id" text PRIMARY KEY,
	"workspace_id" text,
	"chat_id" text,
	"user_id" text,
	"table_name" text NOT NULL,
	"record_id" text NOT NULL,
	"kind" text DEFAULT 'custody' NOT NULL,
	"key_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"box" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_legacy_custody_record_key" ON "e2ee_legacy_custody" ("table_name","record_id");--> statement-breakpoint
CREATE INDEX "e2ee_legacy_custody_chat_id_idx" ON "e2ee_legacy_custody" ("chat_id");--> statement-breakpoint
CREATE INDEX "e2ee_legacy_custody_workspace_id_idx" ON "e2ee_legacy_custody" ("workspace_id");--> statement-breakpoint
ALTER TABLE "e2ee_legacy_custody" ADD CONSTRAINT "e2ee_legacy_custody_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;