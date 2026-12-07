#!/bin/sh
set -eu
# All-in-one image entrypoint: initialize the Postgres data directory on first
# boot (POSTGRES_PASSWORD is applied then and only then), then hand the process
# tree to supervisord. All durable state lives under /data (one volume):
# postgres/, valkey/ (AOF), rustfs/, blobs/ and caddy/.
export PGDATA="${PGDATA:-/data/postgres}"
PG_BIN="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -n 1)"
export PG_BIN POSTGRES_HOST=127.0.0.1
export POSTGRES_USER="${POSTGRES_USER:-radium}"
export POSTGRES_DB="${POSTGRES_DB:-radium}"
export S3_ENDPOINT="${S3_ENDPOINT:-http://127.0.0.1:9000}"
export BLOBS_DIR=/data/blobs
# Caddy's site address (supervisord expands %(ENV_RADIUM_ADDRESS)s, which must be defined).
export RADIUM_ADDRESS="${RADIUM_ADDRESS:-:80}"
export RADIUM_START_APP=true

if [ "${1:-}" = "import:convex" ]; then
  for arg in "$@"; do
    if [ "$arg" = "--dry-run" ]; then
      cd /app/packages/server
      exec ./docker-entrypoint.sh "$@"
    fi
  done
  RADIUM_START_APP=false
fi

if [ "${BLOBS_DRIVER:-fs}" = s3 ] && [ "$S3_ENDPOINT" = http://127.0.0.1:9000 ]; then
  export RUSTFS_ACCESS_KEY="${S3_ACCESS_KEY_ID:?Set S3_ACCESS_KEY_ID}"
  export RUSTFS_SECRET_KEY="${S3_SECRET_ACCESS_KEY:?Set S3_SECRET_ACCESS_KEY}"
else
  export RUSTFS_ACCESS_KEY=radium
  RUSTFS_SECRET_KEY="$(bun -e 'console.log(crypto.randomUUID())')"
  export RUSTFS_SECRET_KEY
fi

install -d -m 0700 -o postgres -g postgres "$PGDATA"
install -d -m 2775 -o postgres -g postgres /var/run/postgresql
install -d -m 0700 -o rustfs -g rustfs /data/rustfs
mkdir -p /data/valkey /data/blobs
if [ "$(stat -c %U /data/valkey)" != radium-valkey ]; then
  chown -R radium-valkey:radium-valkey /data/valkey
fi

if [ ! -f "$PGDATA/PG_VERSION" ]; then
  umask 077
  password_file="$(mktemp)"
  trap 'rm -f "$password_file"' EXIT
  printf '%s\n' "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}" > "$password_file"
  chown postgres:postgres "$password_file"
  runuser -u postgres -- "$PG_BIN/initdb" -D "$PGDATA" -U "$POSTGRES_USER" \
    --pwfile="$password_file" --auth-local=trust --auth-host=scram-sha-256 --encoding=UTF8
  rm -f "$password_file"
  trap - EXIT
  if [ "$POSTGRES_DB" != postgres ]; then
    runuser -u postgres -- "$PG_BIN/pg_ctl" -D "$PGDATA" \
      -o "-c listen_addresses='' -k /var/run/postgresql" -w start
    trap 'runuser -u postgres -- "$PG_BIN/pg_ctl" -D "$PGDATA" -m fast -w stop' EXIT
    runuser -u postgres -- "$PG_BIN/createdb" -h /var/run/postgresql -U "$POSTGRES_USER" -- "$POSTGRES_DB"
    runuser -u postgres -- "$PG_BIN/pg_ctl" -D "$PGDATA" -m fast -w stop
    trap - EXIT
  fi
  umask 022
fi

if [ "$RADIUM_START_APP" = false ]; then
  supervisord -c /app/docker/supervisord.conf &
  supervisor_pid=$!
  trap 'kill -TERM "$supervisor_pid" 2>/dev/null || true; wait "$supervisor_pid" || true' EXIT
  /bin/sh /app/docker/run-server.sh "$@" &
  import_pid=$!
  trap 'kill -TERM "$import_pid" 2>/dev/null || true; wait "$import_pid" || true; exit 143' INT TERM
  wait "$import_pid"
  exit
fi

exec supervisord -c /app/docker/supervisord.conf
