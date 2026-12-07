CREATE TABLE "projects" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"user_id" text,
	"name_box" bytea,
	"name_key_id" text,
	"name_epoch" integer,
	"color" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_sealed_name_check" CHECK (("name_box" is null) = ("name_key_id" is null) and ("name_box" is null) = ("name_epoch" is null))
);
--> statement-breakpoint
CREATE TABLE "user_preferences" (
	"user_id" text PRIMARY KEY,
	"pinned_models" text[] DEFAULT '{}'::text[] NOT NULL,
	"hidden_models" text[] DEFAULT '{}'::text[] NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "name_box" bytea;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "name_key_id" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "name_epoch" integer;--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN "name";--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN "icon";--> statement-breakpoint
CREATE INDEX "projects_workspace_id_created_at_idx" ON "projects" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "projects_user_id_idx" ON "projects" ("user_id");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "user_preferences" ADD CONSTRAINT "user_preferences_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_sealed_name_check" CHECK (("name_box" is null) = ("name_key_id" is null) and ("name_box" is null) = ("name_epoch" is null));