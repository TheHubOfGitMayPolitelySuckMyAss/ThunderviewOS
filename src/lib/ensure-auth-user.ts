import { createAdminClient } from "./supabase/admin";
import { logSystemEvent } from "./system-events";

/**
 * Ensure an auth.users row exists for the given email.
 * If the user already exists, this is a no-op.
 * Uses the service role client's admin API.
 *
 * Gotcha: Supabase admin.createUser leaves email_change and
 * email_change_token_new as NULL, but GoTrue's Go code scans them
 * into non-nullable strings, causing "Database error finding user"
 * on OTP requests. We patch these via updateUserById after creation.
 */
export async function ensureAuthUser(email: string): Promise<void> {
  const admin = createAdminClient("system-internal");
  const normalized = email.toLowerCase();

  // createUser with email_confirm: true is idempotent-ish —
  // it errors with "User already registered" if the email exists.
  const { data, error } = await admin.auth.admin.createUser({
    email: normalized,
    email_confirm: true,
  });

  // "User already registered" is expected and safe to ignore
  if (error && !error.message.includes("already been registered")) {
    console.error(`ensureAuthUser failed for ${normalized}:`, error.message);
    return;
  }

  // Patch nullable string columns that GoTrue expects to be non-null.
  // updateUserById triggers GoTrue to normalize these fields.
  if (data?.user?.id) {
    await admin.auth.admin.updateUserById(data.user.id, {}).catch((err) => {
      // Non-fatal — user is created, login may need manual DB fix
      console.error(`ensureAuthUser patch failed for ${normalized}:`, err);
    });
  }
}

/**
 * Ensure auth.users rows exist for ALL of a member's emails.
 *
 * Multi-email login (member_emails secondary rows) requires an auth.users
 * row per email — GoTrue doesn't know about member_emails, so signInWithOtp
 * against a secondary fails with "Signups not allowed for otp" if no auth
 * row exists for that address. Every code path that inserts into
 * member_emails MUST end with this call. Idempotent: ensureAuthUser swallows
 * "already registered".
 */
export async function ensureAuthUsersForMember(memberId: string): Promise<void> {
  const admin = createAdminClient("system-internal");
  const { data, error } = await admin
    .from("member_emails")
    .select("email")
    .eq("member_id", memberId);

  if (error) {
    console.error(`ensureAuthUsersForMember failed to load emails for ${memberId}:`, error.message);
    return;
  }

  for (const row of data ?? []) {
    await ensureAuthUser(row.email);
  }
}

/**
 * Remove the login for an email that was just removed from a member, which
 * also signs out every browser using it. The inverse of ensureAuthUser.
 *
 * Without this, a deleted address stays signed in indefinitely as a
 * non-member: the proxy bounces every portal click to the login flow and
 * the person can't get in with their current address in that browser
 * (John Blakie, Safari, 2026-09-01 → 2026-12-03).
 *
 * The RPC refuses while the email is still on any member, so this can never
 * lock out a current member. Failure is logged as error.caught, never silent.
 */
export async function removeAuthUserForEmail(
  email: string,
  memberId: string | null
): Promise<void> {
  const admin = createAdminClient("system-internal");
  const normalized = email.toLowerCase();
  const { data, error } = await admin.rpc("delete_auth_user_by_email", {
    p_email: normalized,
  });

  if (error) {
    console.error(`removeAuthUserForEmail failed for ${normalized}:`, error.message);
    await logSystemEvent({
      event_type: "error.caught",
      subject_member_id: memberId,
      summary: `Failed to remove login for deleted email ${normalized}`,
      metadata: { source: "remove-auth-user", cause: error.message, email: normalized },
    });
    return;
  }

  await logSystemEvent({
    event_type: "auth.login_removed",
    subject_member_id: memberId,
    summary: data
      ? `Removed login for deleted email ${normalized}`
      : `No login removed for ${normalized} (none existed, or the email is still on a member)`,
    metadata: { email: normalized, auth_user_id: data ?? null },
  });
}
