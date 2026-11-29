import { e2eeRouter } from "../e2ee/router";
import { filesRouter } from "../files/router";
import { loggingRouter } from "../logging/router";
import { systemRouter } from "../system/router";
import { router } from "./init";

/**
 * The root router. Domains mount their routers here; every first-party client imports
 * `AppRouter` from `server/trpc` with `import type` only.
 */
export const appRouter = router({
  e2ee: e2eeRouter,
  files: filesRouter,
  logging: loggingRouter,
  system: systemRouter,
});

export type AppRouter = typeof appRouter;
