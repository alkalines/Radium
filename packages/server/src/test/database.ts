import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import { testEnv } from "./services";

let migrated: Promise<void> | undefined;

/**
 * Applies the checked-in migrations (`drizzle/`) to the test database, once per test process.
 * Call it in `beforeAll` of every suite that reads or writes tables. Tests share the database, so
 * they create their own users/workspaces and never assume empty tables.
 */
export function migrateTestDatabase(): Promise<void> {
  migrated ??= (async () => {
    const client = new SQL(testEnv.DATABASE_URL);
    try {
      await migrate(drizzle({ client }), {
        migrationsFolder: new URL("../../drizzle", import.meta.url).pathname,
      });
    } finally {
      await client.close();
    }
  })();
  return migrated;
}
