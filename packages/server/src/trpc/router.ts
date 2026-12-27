import { acpRouter } from "agent-runtime/acp/router";
import { adminRouter } from "../admin/router";
import { chatsRouter } from "chatroom/chats/router";
import { permissionsRouter } from "chatroom/dashboards/permissions";
import { dashboardsRouter } from "chatroom/dashboards/router";
import { createSkillRouter } from "chatroom/chats/skill-settings";
import { dispatchSkillSettings } from "agent-runtime/workers/skill-settings";
import { e2eeRouter } from "../e2ee/router";
import { filesRouter } from "../files/router";
import { gatewayRouter } from "gateway/gateway/router";
import { liveRouter } from "platform/live/router";
import { loggingRouter } from "platform/logging/router";
import { notificationsRouter } from "observability/notifications/router";
import { preferencesRouter } from "platform/preferences/router";
import { projectsRouter } from "platform/projects/router";
import { systemRouter } from "platform/system/router";
import { telemetryRouter } from "observability/telemetry/router";
import { toolsRouter } from "chatroom/tools/router";
import { usageRouter } from "../usage/router";
import { workerRouter, workersRouter } from "agent-runtime/workers/router";
import { workspacesRouter } from "platform/workspaces/router";
import { router } from "platform/trpc/init";

/**
 * The root router. Domains mount their routers here; every first-party client imports
 * `AppRouter` from `server/trpc` with `import type` only.
 */
export const appRouter = router({
  acp: acpRouter,
  /** Instance-admin surface (grant-checked per call; see `admin/README.md`). */
  admin: adminRouter,
  chats: chatsRouter,
  dashboards: dashboardsRouter,
  skills: createSkillRouter(dispatchSkillSettings),
  e2ee: e2eeRouter,
  files: filesRouter,
  gateway: gatewayRouter,
  live: liveRouter,
  logging: loggingRouter,
  notifications: notificationsRouter,
  preferences: preferencesRouter,
  /** Each person's own answers to agents' permission prompts, per workspace. */
  permissions: permissionsRouter,
  projects: projectsRouter,
  system: systemRouter,
  telemetry: telemetryRouter,
  tools: toolsRouter,
  usage: usageRouter,
  workspaces: workspacesRouter,
  /** Owner management of Workers (browser session). */
  workers: workersRouter,
  /** The Worker's own API (machine access token). */
  worker: workerRouter,
});

export type AppRouter = typeof appRouter;
