import { limitsRouter } from "../limits/router";
import { router } from "platform/trpc/init";
import { credentialsRouter } from "./credentials-router";
import { keysRouter } from "./keys-router";
import { modelsRouter } from "./models-router";
import { providersRouter } from "./providers-router";
import { routingRouter } from "./routing-router";
import { playgroundRouter } from "./playground";

/**
 * Gateway procedures (`gateway.*`). Every configuration procedure is owner-only; members only read
 * the routable model list (`gateway.models.available`).
 */
export const gatewayRouter = router({
  playground: playgroundRouter,
  providers: providersRouter,
  credentials: credentialsRouter,
  models: modelsRouter,
  keys: keysRouter,
  routing: routingRouter,
  limits: limitsRouter,
});
