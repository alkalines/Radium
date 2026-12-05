import { AsyncLocalStorage } from "node:async_hooks";

import type { Database } from "../ports/types";

const openTransaction = new AsyncLocalStorage<Database>();

/**
 * The Drizzle instance handed to Better Auth's adapter. Every transaction Better Auth opens on it
 * (its adapter runs with `transaction: true`) is published to {@link authDatabase} for the
 * duration of the callback.
 *
 * Why: OPAQUE sign-up creates the user, calls `commitPayload`/`activatePayload` and creates the
 * account inside one Better Auth transaction. The payload hooks write `e2ee_*` rows that reference
 * `user`; on another connection they could not see the uncommitted user (foreign key failure) and
 * would not roll back with a failed sign-up. The plugin passes hooks no transaction handle, and
 * Better Auth's own adapter cannot run arbitrary SQL, so the handle travels through this storage.
 */
export function shareAuthTransactions(db: Database): Database {
  const transaction: Database["transaction"] = (run, config) => {
    return db.transaction((tx) => openTransaction.run(tx, () => run(tx)), config);
  };

  return new Proxy(db, {
    get(target, property) {
      if (property === "transaction") return transaction;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The database the OPAQUE hooks must write through: Better Auth's open transaction when the hook
 * runs inside one (sign-up), otherwise `db`.
 */
export function authDatabase(db: Database): Database {
  return openTransaction.getStore() ?? db;
}
