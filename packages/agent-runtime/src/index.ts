/**
 * The mount surface the host composition root wires once per process. Like the platform, gateway
 * and chatroom packages, the tRPC fragments stay plain constants: their procedures read the
 * per-request database and the host-wired ports (routable-model listing, notifications) from the
 * platform context instead of closing over a service object. The remaining host seams — the
 * token issuer, Worker sockets, downlink, selection policy, chat tools and key admission — are
 * deep modules (`agent-runtime/workers/*`, `agent-runtime/acp/*`), imported directly by
 * `packages/server/src/http/services.ts` and `jobs/handlers.ts`.
 */
export { acpRouter } from "./acp/router";
export { createAcpChatPort } from "./acp/chat-port";
export { createChatDeletedHandler } from "./acp/chat-deleted";
export { agentUsageProcedures } from "./usage/router";
export { workerKeyProcedures } from "./workers/keys";
export { workerRouter, workersRouter } from "./workers/router";
