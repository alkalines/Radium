#!/bin/sh
set -eu
cd /app/packages/server
# Wait for Postgres (started by supervisord alongside us), then hand off to the
# server entrypoint, which applies Drizzle migrations and execs the server.
until "${PG_BIN:?PG_BIN is not set}/pg_isready" -h 127.0.0.1 -p 5432 -U "${POSTGRES_USER:-radium}" >/dev/null 2>&1; do
  sleep 1
done
exec ./docker-entrypoint.sh
