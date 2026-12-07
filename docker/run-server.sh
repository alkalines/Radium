#!/bin/sh
set -eu
cd /app/packages/server
# Compose uses the image's server entrypoint directly; the AIO starts its own
# storage processes concurrently and must wait for them before migrating.
attempt=0
until "$PG_BIN/pg_isready" -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1 \
  && [ "$(valkey-cli ping 2>/dev/null)" = PONG ] \
  && curl -fsS --max-time 2 http://127.0.0.1:9000/health/ready >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo "Postgres, Valkey or RustFS did not become ready" >&2
    exit 1
  fi
  sleep 1
done

if [ "${BLOBS_DRIVER:-fs}" = s3 ] && [ "$S3_ENDPOINT" = http://127.0.0.1:9000 ]; then
  RC_HOST_radium="$(bun -e '
    const encode = encodeURIComponent;
    console.log(`http://${encode(process.env.RUSTFS_ACCESS_KEY)}:${encode(process.env.RUSTFS_SECRET_KEY)}@127.0.0.1:9000`);
  ')"
  export RC_HOST_radium
  rc bucket create "radium/${S3_BUCKET:?Set S3_BUCKET}" --ignore-existing
  unset RC_HOST_radium
fi

exec ./docker-entrypoint.sh "$@"
