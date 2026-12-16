import { defineConfig } from "nitro";

export default defineConfig({
  // Bun is the reference self-host runtime; `build:node` overrides this with `--preset node_server`.
  preset: "bun",
  serverEntry: "./server.ts",
  features: { websocket: true },
  // The Bun adapter (`src/ports/bun.ts`) imports `bun`. Node builds keep that import unresolved:
  // the adapter is only loaded when the process actually runs on Bun.
  builtinModules: ["bun"],
  // File routes win over the server entry's catch-all, so the socket route is served by crossws
  // and every other path reaches Hono.
  routes: {
    "/api/ws": "./src/http/ws.ts",
  },
  plugins: ["./src/http/lifecycle.ts"],
  // Tasks are the unit of scheduled work: `tasks/<group>/<name>.ts` is the task `<group>:<name>`
  // (`defineTask` from `nitro/task`), and `scheduledTasks` maps cron expressions to task names.
  // Nitro only scans `tasks/` below a scan dir, and this app has no `serverDir`, hence `.`.
  // A later cron is one file plus one entry here. Cloudflare/Vercel presets turn the same entries
  // into Cron Triggers / Vercel Cron; the bun and node presets run them in-process.
  scanDirs: ["."],
  experimental: { tasks: true },
  scheduledTasks: {
    "17 * * * *": ["jobs:prune"],
    // Usage polls and budget rollovers every minute (adapters set their own pace through
    // `next_poll_at`); chats whose generation process died are reaped every minute. Expired
    // ChatGPT sessions, old limit events, expired invites and unreferenced files are pruned hourly.
    // `jobs:drain` is the edge presets' job runner (on Bun/Node it is a backstop next to the
    // in-process worker): each tick drains the outbox in batches until quiet.
    "* * * * *": ["gateway:models-sync", "limits:poll", "chats:reap", "jobs:drain"],
    "23 * * * *": [
      "limits:prune",
      "subscriptions:prune",
      "files:sweep",
      "e2ee:prune",
      "notifications:prune",
    ],
    // Finished Worker tasks (kept five minutes), expired setup codes and old pairing secrets;
    // finished ACP commands, expired ACP intent and resolved ACP interactions.
    "*/5 * * * *": ["workers:prune", "acp:prune"],
    // Telemetry: retention and garbage collection hourly; a daily sweep queues a collection for
    // every workspace that holds telemetry (covers deletions that cascade without a writer).
    "41 * * * *": ["telemetry:prune"],
    "47 3 * * *": ["telemetry:sweep"],
  },
});
