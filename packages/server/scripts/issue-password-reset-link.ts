/**
 * Operator tool: prints a one-hour, single-use password reset link for an account, to hand to the
 * user out of band. Reads the server environment (`packages/server/.env`, or the container's).
 *
 *   bun run auth:reset-link user@example.com
 *
 * Earlier links of the user stop working. Accounts that never set up encryption get an enrolment
 * link. The link is printed to stdout only, never logged: treat it like a password.
 */
import { issuePasswordResetLink } from "platform/auth/password-reset";
import { readEnv } from "platform/env";
import { createServices } from "../src/http/services";
import { createPorts } from "platform/ports";

const email = process.argv[2];
if (!email) {
  console.error("usage: bun run auth:reset-link <email>");
  process.exit(2);
}

const env = readEnv();
const ports = await createPorts(env);
try {
  const { auth } = await createServices(env, ports);
  const result = await issuePasswordResetLink(auth, email);
  if (result.status === "not-found") {
    console.error("No account has this email.");
    process.exitCode = 1;
  } else {
    console.log(result.url);
    console.error(`Valid until ${new Date(result.expiresAt).toISOString()}.`);
  }
} finally {
  await ports.close();
}
