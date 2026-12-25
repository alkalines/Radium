ALTER TABLE "workspace_settings" ADD COLUMN "response_format" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "response_format" text;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_response_format_check" CHECK ("response_format" is null or "response_format" in ('markdown', 'openui'));--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_response_format_check" CHECK ("response_format" is null or "response_format" in ('markdown', 'openui'));--> statement-breakpoint
UPDATE "chats" SET "builtin_tool_sets" = array_remove("builtin_tool_sets", 'openui') WHERE 'openui' = ANY("builtin_tool_sets");--> statement-breakpoint
UPDATE "workspace_settings" SET "builtin_tool_sets" = array_remove("builtin_tool_sets", 'openui') WHERE 'openui' = ANY("builtin_tool_sets");