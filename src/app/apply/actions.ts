"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { sendNewApplicationNotification, sendSpamBlockedReviewAlert } from "@/lib/email-send";
import { verifyFormToken } from "@/lib/form-token";
import { logSystemEvent } from "@/lib/system-events";

// A real applicant takes seconds-to-minutes on a 12-field form; a token that
// fires in under 3s, or is replayed more than 12h after issue, is a bot.
const MIN_FILL_MS = 3_000;
const MAX_AGE_MS = 12 * 60 * 60 * 1000;
// A blocked submission that took at least this long, on a valid token, is
// plausibly a person tripped by autofill — alert the admin instead of only
// logging. Over-alerting on a patient bot is fine; silence on a human isn't.
const HUMAN_FILL_MS = 30_000;

export async function submitApplication(formData: {
  firstName: string;
  lastName: string;
  email: string;
  linkedinProfile: string;
  gender: string;
  race: string;
  orientation: string;
  companyName: string;
  companyWebsite: string;
  attendeeStagetype: string;
  iAmCeo: string | null;
  isNotServices: string | null;
  formToken?: string;
  honeypot?: string;
}): Promise<{ success: boolean; alreadyMember?: boolean; error?: string }> {
  const admin = createAdminClient("public-flow");
  const normalizedEmail = formData.email.trim().toLowerCase();

  // Anti-spam gate. Drop bots SILENTLY — return the same `{ success: true }`
  // a real submit gets so the spammer is routed to the thanks page and can't
  // tell they were filtered. No application row.
  // Every drop logs the FULL submission to system_events so a false positive
  // is recoverable without asking the person to re-apply. A drop that looks
  // human (valid token, took a human amount of time) also emails the admin —
  // a real applicant was silently dropped by browser autofill on 2026-12-03
  // and nobody knew.
  const ageMs = verifyFormToken(formData.formToken);
  const spamReason = ((): string | null => {
    if (formData.honeypot && formData.honeypot.trim() !== "") return "honeypot";
    if (ageMs === null) return "bad_token";
    if (ageMs < MIN_FILL_MS) return "too_fast";
    if (ageMs > MAX_AGE_MS) return "stale_token";
    return null;
  })();

  if (spamReason) {
    const looksHuman =
      ageMs !== null && ageMs >= HUMAN_FILL_MS && ageMs <= MAX_AGE_MS;
    const { formToken: _t, ...submission } = formData;
    void _t;
    await logSystemEvent({
      event_type: "application.spam_blocked",
      actor_label: "public-flow",
      summary: `Blocked spam application (${spamReason})`,
      metadata: {
        reason: spamReason,
        email: normalizedEmail,
        fill_ms: ageMs,
        looks_human: looksHuman,
        submission,
      },
    });
    if (looksHuman) {
      await sendSpamBlockedReviewAlert({
        reason: spamReason,
        fillMs: ageMs,
        submission: { ...submission, email: normalizedEmail },
      });
    }
    return { success: true };
  }

  // Pre-check: if email already maps to an active (non-kicked-out) member,
  // short-circuit to a "you're already a member" response — no application
  // row, no admin notification. Kicked-out re-applications
  // fall through to the normal flow so they land in the pending queue with
  // a flag for manual review.
  const { data: existingEmail } = await admin
    .from("member_emails")
    .select("member_id, members(kicked_out)")
    .eq("email", normalizedEmail)
    .maybeSingle();

  if (existingEmail) {
    const member = existingEmail.members as unknown as { kicked_out: boolean } | null;
    if (member && !member.kicked_out) {
      return { success: true, alreadyMember: true };
    }
  }

  const { data, error } = await admin.from("applications").insert({
    first_name: formData.firstName.trim(),
    last_name: formData.lastName.trim(),
    email: normalizedEmail,
    linkedin_profile: formData.linkedinProfile.trim(),
    gender: formData.gender,
    race: formData.race,
    orientation: formData.orientation,
    company_name: formData.companyName.trim(),
    company_website: formData.companyWebsite.trim(),
    attendee_stagetype: formData.attendeeStagetype,
    i_am_my_startups_ceo: formData.iAmCeo,
    my_startup_is_not_a_services_business: formData.isNotServices,
    status: "pending",
    submitted_on: new Date().toISOString(),
    member_id: null,
  }).select("id").single();

  if (error) return { success: false, error: error.message };


  // Notify admin — must await or serverless may terminate before send completes
  await sendNewApplicationNotification({
    id: data.id,
    firstName: formData.firstName.trim(),
    lastName: formData.lastName.trim(),
    email: normalizedEmail,
    companyName: formData.companyName.trim(),
    companyWebsite: formData.companyWebsite.trim(),
    linkedinProfile: formData.linkedinProfile.trim(),
    attendeeStagetype: formData.attendeeStagetype,
  });

  return { success: true };
}
