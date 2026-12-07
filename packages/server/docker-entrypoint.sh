#!/bin/sh
set -eu
# Assemble DATABASE_URL from its parts when only POSTGRES_* are given (the Compose
# stack): a generated password can contain '/' or other URL metacharacters, so the
# credentials must be percent-encoded rather than interpolated raw. A directly
# provided DATABASE_URL wins.
if [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL="$(bun -e '
    const e = encodeURIComponent;
    const user = e(process.env.POSTGRES_USER || "radium");
    const password = e(process.env.POSTGRES_PASSWORD || "");
    const host = process.env.POSTGRES_HOST || "postgres";
    const db = e(process.env.POSTGRES_DB || "radium");
    console.log(`postgres://${user}:${password}@${host}:5432/${db}`);
  ')"
  export DATABASE_URL
fi
if [ "${1:-}" = "import:convex" ]; then
  shift
  for arg in "$@"; do
    if [ "$arg" = "--dry-run" ]; then
      exec bun import-convex.mjs "$@"
    fi
  done
  bun run db:migrate
  exec bun import-convex.mjs "$@"
fi

# Apply the checked-in Drizzle migrations before starting the server.
bun run db:migrate
exec bun .output/server/index.mjs
