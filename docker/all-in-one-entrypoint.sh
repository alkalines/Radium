#!/bin/sh
set -eu
# All-in-one image entrypoint: initialize the Postgres data directory on first
# boot (POSTGRES_PASSWORD is applied then and only then), then hand the process
# tree to supervisord. All durable state lives under /data (one volume):
# postgres/, valkey/ (AOF) and blobs/.
export PGDATA="${PGDATA:-/data/postgres}"
PG_BIN="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -n 1)"
export PG_BIN POSTGRES_HOST=127.0.0.1

mkdir -p "$PGDATA" /data/valkey /data/blobs /var/run/postgresql
chown postgres:postgres "$PGDATA" /var/run/postgresql
chmod 2775 /var/run/postgresql

if [ ! -f "$PGDATA/PG_VERSION" ]; then
  umask 077
  printf '%s' "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}" > /tmp/pg-superuser-password
  chown postgres:postgres /tmp/pg-superuser-password
  su postgres -c "$PG_BIN/initdb -D $PGDATA -U ${POSTGRES_USER:-radium} --pwfile=/tmp/pg-superuser-password --auth-local=trust --auth-host=md5 --encoding=UTF8"
  rm -f /tmp/pg-superuser-password
  su postgres -c "$PG_BIN/pg_ctl -D $PGDATA -l /tmp/pg-init.log -o '-h 127.0.0.1 -p 5432 -k /var/run/postgresql' -w start"
  # Local-socket trust makes this password-free; the database already exists when
  # POSTGRES_DB matches the superuser name, hence `|| true`.
  su postgres -c "$PG_BIN/createdb -h /var/run/postgresql -U ${POSTGRES_USER:-radium} ${POSTGRES_DB:-radium}" || true
  su postgres -c "$PG_BIN/pg_ctl -D $PGDATA -w stop"
fi

exec supervisord -c /app/docker/supervisord.conf
