#!/bin/sh
set -eu
# Postgres in the foreground (supervisord manages it, as the postgres user —
# Postgres refuses to run as root). PG_BIN/PGDATA are set by the entrypoint.
exec "${PG_BIN:?PG_BIN is not set}/postgres" \
  -D "${PGDATA:-/data/postgres}" \
  -h 127.0.0.1 -p 5432 \
  -k /var/run/postgresql
