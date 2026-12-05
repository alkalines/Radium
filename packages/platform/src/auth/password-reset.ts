import { APIError } from "better-auth/api";

import type { Auth } from "./auth";

export type PasswordResetLink =
  | { status: "issued"; url: string; expiresAt: number }
  | { status: "not-found" };

/**
 * Operator tool (`bun run auth:reset-link <email>`, `scripts/issue-password-reset-link.ts`): mints
 * a one-hour, single-use OPAQUE reset link and returns it to the operator, who hands it to the
 * user. Server-side only: an HTTP endpoint would let anyone take over accounts (audit I3). Never
 * log the link; it is as sensitive as a password until it expires or is used.
 *
 * Issuing a link invalidates every earlier link of the user (`revokePrevious`), so only the
 * newest one handed out works. Classic accounts that have not set up encryption get an enrolment
 * link: using it creates their first OPAQUE password with new keys and removes the classic one.
 *
 * @returns the link and its expiry (epoch ms), or `not-found` when no account has this email.
 */
export async function issuePasswordResetLink(
  auth: Auth,
  email: string,
): Promise<PasswordResetLink> {
  try {
    const { url, expiresAt } = await auth.api.createPasswordResetToken({
      body: { email, revokePrevious: true, allowEnrolment: true },
    });
    return { status: "issued", url, expiresAt: new Date(expiresAt).getTime() };
  } catch (error) {
    if (error instanceof APIError && error.status === "NOT_FOUND") return { status: "not-found" };
    throw error;
  }
}
