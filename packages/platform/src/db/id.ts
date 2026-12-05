import { v7 } from "uuid";

/**
 * Primary key for a new row: a UUIDv7 string, time-ordered so inserts stay index-friendly.
 * Imported rows keep their Convex or Better Auth id verbatim (E2EE AAD binds them), which is why
 * every primary key column is `text`, never `uuid`.
 */
export function newId(): string {
  return v7();
}
