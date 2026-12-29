# syntax=docker/dockerfile:1.7
# Build from the repository root: docker build -f packages/server/Dockerfile .

FROM oven/bun:1 AS builder
ENV OPENUI_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile \
 && bun run --cwd packages/server build \
 && bun build packages/server/scripts/import-convex.ts --target=bun --outfile=/app/import-convex.mjs

FROM oven/bun:1 AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV OPENUI_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
ENV PORT=3001
# The Nitro output is self-contained except for traced node_modules; the entrypoint also
# runs `db:migrate`, so the Drizzle migrations, config and schema sources come along.
COPY --from=builder /app/node_modules ./node_modules
# The workspace's own node_modules holds drizzle-kit (the entrypoint's `db:migrate`);
# its symlinks resolve into the root .bun store copied above.
COPY --from=builder /app/packages/server/node_modules ./packages/server/node_modules
COPY --from=builder /app/packages/server/.output ./packages/server/.output
COPY --from=builder /app/packages/server/drizzle ./packages/server/drizzle
COPY --from=builder /app/packages/server/src ./packages/server/src
COPY --from=builder /app/packages/server/drizzle.config.ts ./packages/server/drizzle.config.ts
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/import-convex.mjs ./packages/server/import-convex.mjs
COPY --from=builder /app/packages/server/docker-entrypoint.sh ./packages/server/docker-entrypoint.sh
RUN chmod +x /app/packages/server/docker-entrypoint.sh
WORKDIR /app/packages/server
EXPOSE 3001
ENTRYPOINT ["./docker-entrypoint.sh"]
