import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { workers } from "./workers";
import { workspaces } from "./workspaces";

/** A null Worker applies to the whole workspace. Never broaden a rule on Worker deletion. */
export const workspaceSkillStates = pgTable(
  "workspace_skill_states",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: ["system", "user", "project"] }).notNull(),
    name: text("name").notNull(),
    workerId: text("worker_id").references(() => workers.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedByUserId: text("updated_by_user_id").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    check(
      "workspace_skill_states_scope_check",
      sql`${table.scope} in ('user','project') or (${table.scope} = 'system' and ${table.workerId} is null)`,
    ),
    uniqueIndex("workspace_skill_states_global_key")
      .on(table.workspaceId, table.scope, table.name)
      .where(sql`${table.workerId} is null`),
    uniqueIndex("workspace_skill_states_worker_key")
      .on(table.workspaceId, table.scope, table.name, table.workerId)
      .where(sql`${table.workerId} is not null`),
  ],
);
