# syntax=docker/dockerfile:1.7
# Build from the repository root: docker build -f apps/web/Dockerfile .

FROM oven/bun:1 AS builder
ENV OPENUI_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile && bun run --cwd apps/web vite:build

FROM oven/bun:1 AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV OPENUI_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
ENV PORT=3000
# The Nitro output is self-contained except for traced node_modules (resolved from
# the parent /app/node_modules at runtime).
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/web/.output ./apps/web/.output
COPY --from=builder /app/apps/web/package.json ./apps/web/package.json
WORKDIR /app/apps/web
EXPOSE 3000
CMD ["bun", ".output/server/index.mjs"]
