/**
 * Operator CLI for instance-admin grants: bootstrap (grant on an instance with no admins yet)
 * and break-glass recovery. Reads the server environment (`packages/server/.env`, or the
 * container's); grant and revoke are audit-recorded with a null actor and the `cli` source.
 *
 *   bun run admin:grant <userId|email>
 *   bun run admin:revoke [--revoke-last-admin] <userId|email>
 *   bun run admin:list
 *
 * The tRPC surface cannot create the first admin, so this script is the only bootstrap path;
 * afterwards everyday grant/revoke goes through the audited `admin.*` procedures.
 */
import { TRPCError } from "@trpc/server";
import { desc, eq } from "drizzle-orm";
import { readEnv } from "platform/env";
import { createPorts } from "platform/ports";
import { instanceAdmins } from "platform/db/schema/admin";
import { user } from "platform/db/schema/auth";

import { grantAdmin, resolveUserId, revokeAdmin } from "../src/admin/grants";
import { createServices } from "../src/http/services";

const [command, ...args] = process.argv.slice(2);
const flags = args.filter((arg) => arg.startsWith("--"));
const positional = args.filter((arg) => !arg.startsWith("--"));
const identifier = positional[0];

function usage(): never {
  console.error(
    "usage: bun run admin:grant <userId|email> | admin:revoke [--revoke-last-admin] <userId|email> | admin:list",
  );
  process.exit(2);
}

if (command !== "grant" && command !== "revoke" && command !== "list") usage();
if (command !== "list" && !identifier) usage();

const env = readEnv();
const ports = await createPorts(env);
try {
  const { ports: servicePorts } = await createServices(env, ports);
  const db = servicePorts.db;

  if (command === "list") {
    const rows = await db
      .select({
        userId: instanceAdmins.userId,
        email: user.email,
        createdAt: instanceAdmins.createdAt,
      })
      .from(instanceAdmins)
      .innerJoin(user, eq(user.id, instanceAdmins.userId))
      .orderBy(desc(instanceAdmins.createdAt));
    if (rows.length === 0) {
      console.log("No instance admins.");
    } else {
      for (const row of rows) {
        console.log(`${row.email} (${row.userId}) since ${row.createdAt.toISOString()}`);
      }
    }
  } else {
    const resolved = identifier ? await resolveUserId(db, identifier) : null;
    if (!resolved) {
      console.error(`No user matches "${identifier}".`);
      process.exitCode = 1;
    } else if (command === "grant") {
      await grantAdmin(db, { targetUserId: resolved, actorId: null, source: "cli" });
      const [granted] = await db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.id, resolved));
      console.log(`Granted instance admin to ${granted?.email ?? resolved} (${resolved}).`);
    } else {
      await revokeAdmin(db, {
        targetUserId: resolved,
        actorId: null,
        source: "cli",
        allowRevokeLast: flags.includes("--revoke-last-admin"),
      });
      const [revoked] = await db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.id, resolved));
      console.log(`Revoked instance admin from ${revoked?.email ?? resolved} (${resolved}).`);
    }
  }
} catch (error) {
  if (error instanceof TRPCError) {
    console.error(error.message);
    process.exitCode = 1;
  } else {
    throw error;
  }
} finally {
  await ports.close();
}
