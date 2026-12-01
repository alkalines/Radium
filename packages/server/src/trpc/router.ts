import { e2eeRouter } from "../e2ee/router";
import { filesRouter } from "../files/router";
import { gatewayRouter } from "../gateway/router";
import { liveRouter } from "../live/router";
import { loggingRouter } from "../logging/router";
import { preferencesRouter } from "../preferences/router";
import { projectsRouter } from "../projects/router";
import { systemRouter } from "../system/router";
import { workspacesRouter } from "../workspaces/router";
import { router } from "./init";

/**
 * The root router. Domains mount their routers here; every first-party client imports
 * `AppRouter` from `server/trpc` with `import type` only.
 */
export const appRouter = router({
  e2ee: e2eeRouter,
  files: filesRouter,
  gateway: gatewayRouter,
  live: liveRouter,
  logging: loggingRouter,
  preferences: preferencesRouter,
  projects: projectsRouter,
  system: systemRouter,
  workspaces: workspacesRouter,
});

export type AppRouter = typeof appRouter;
