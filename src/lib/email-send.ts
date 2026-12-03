/**
 * Transactional email sending utilities.
 * Each function loads the template from email_templates, renders variables,
 * and sends via Resend. Failures are logged but do not throw — email
 * delivery should not block the triggering action.
 */

import { Resend } from "resend";
import { createAdminClient } from "@/lib/supabase/admin";
import { EMAIL_FROM, bodyToHtml } from "@/lib/email";
import { formatDateFriendly } from "@/lib/format";
import { logSystemEvent } from "@/lib/system-events";
import { generateApplicationActionToken } from "@/lib/application-action-token";
import { escapeHtml } from "@/lib/gmail/send";

const resend = new Resend(process.env.RESEND_API_KEY!);

async function getTemplate(slug: string) {
  const admin = createAdminClient("system-internal");
  const { data } = await admin
    .from("email_templates")
    .select("subject, body")
    .eq("slug", slug)
    .single();
  return data;
}

/**
 * Look up a member's primary email + first_name in one round trip.
 * Returns null on no row (caller decides whether to log + skip or throw).
 * Local to this module — public callers should use getMemberPrimaryEmail
 * from @/lib/member-lookup if they only need the address.
 */
async function getRecipient(
  memberId: string
): Promise<{ email: string; first_name: string } | null> {
  const admin = createAdminClient("system-internal");
  const { data, error } = await admin
    .from("member_emails")
    .select("email, members!inner(first_name)")
    .eq("member_id", memberId)
    .eq("is_primary", true)
    .limit(1)
    .single();
  if (error || !data) return null;
  return {
    email: data.email,
    first_name: (data.members as unknown as { first_name: string }).first_name,
  };
}

/**
 * Send approval email to a newly approved member.
 */
export async function sendApprovalEmail(memberId: string): Promise<void> {
  try {
    const recipient = await getRecipient(memberId);
    if (!recipient) return;

    const template = await getTemplate("approval");
    if (!template) return;

    const subject = template.subject.replace(/\[member\.firstname\]/g, recipient.first_name);
    const body = template.body.replace(/\[member\.firstname\]/g, recipient.first_name);

    await resend.emails.send({
      from: EMAIL_FROM,
      to: recipient.email,
      subject,
      html: bodyToHtml(body),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      subject_member_id: memberId,
      summary: `Sent approval email to ${recipient.email}`,
      metadata: { template: "approval", recipient: recipient.email, member_id: memberId },
    });
  } catch (err) {
    console.error("[email] Failed to send approval email:", err);
  }
}

/**
 * Send re-application email to an existing member who applied again.
 */
export async function sendReApplicationEmail(memberId: string): Promise<void> {
  try {
    const recipient = await getRecipient(memberId);
    if (!recipient) return;

    const template = await getTemplate("re-application");
    if (!template) return;

    const subject = template.subject.replace(/\[member\.firstname\]/g, recipient.first_name);
    const body = template.body.replace(/\[member\.firstname\]/g, recipient.first_name);

    await resend.emails.send({
      from: EMAIL_FROM,
      to: recipient.email,
      subject,
      html: bodyToHtml(body),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      subject_member_id: memberId,
      summary: `Sent re-application email to ${recipient.email}`,
      metadata: { template: "re-application", recipient: recipient.email, member_id: memberId },
    });
  } catch (err) {
    console.error("[email] Failed to send re-application email:", err);
  }
}

/**
 * Send rejection email to an applicant.
 */
export async function sendRejectionEmail(applicationId: string): Promise<void> {
  try {
    const admin = createAdminClient("system-internal");
    const { data: app } = await admin
      .from("applications")
      .select("first_name, email")
      .eq("id", applicationId)
      .single();

    if (!app) return;

    const template = await getTemplate("rejection");
    if (!template) return;

    const subject = template.subject.replace(/\[applicant\.firstname\]/g, app.first_name);
    const body = template.body.replace(/\[applicant\.firstname\]/g, app.first_name);

    await resend.emails.send({
      from: EMAIL_FROM,
      to: app.email,
      subject,
      html: bodyToHtml(body),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      summary: `Sent rejection email to ${app.email}`,
      metadata: {
        template: "rejection",
        recipient: app.email,
        application_id: applicationId,
      },
    });
  } catch (err) {
    console.error("[email] Failed to send rejection email:", err);
  }
}

/**
 * Send fulfillment email (dinner details) to a member.
 *
 * By default, errors are logged and swallowed (existing behavior for Stripe
 * webhook and comp ticket callers). Pass throwOnError: true to let failures
 * propagate — used by the fulfill-tickets cron so it can leave the ticket
 * as 'purchased' and retry on the next run.
 */
export async function sendFulfillmentEmail(
  memberId: string,
  dinnerId: string,
  options?: { throwOnError?: boolean }
): Promise<void> {
  try {
    const admin = createAdminClient("system-internal");

    const recipient = await getRecipient(memberId);
    if (!recipient) {
      const msg = `No primary email for member ${memberId}`;
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const { data: dinner } = await admin
      .from("dinners")
      .select("date, venue, address")
      .eq("id", dinnerId)
      .single();

    if (!dinner) {
      const msg = `Dinner ${dinnerId} not found`;
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const template = await getTemplate("fulfillment");
    if (!template) {
      const msg = "Fulfillment email template not found";
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const render = (text: string) =>
      text
        .replace(/\[member\.firstname\]/g, recipient.first_name)
        .replace(/\[dinner\.date\]/g, formatDateFriendly(dinner.date))
        .replace(/\[dinner\.venue\]/g, dinner.venue)
        .replace(/\[dinner\.address\]/g, dinner.address);

    const { error } = await resend.emails.send({
      from: EMAIL_FROM,
      to: recipient.email,
      subject: render(template.subject),
      html: bodyToHtml(render(template.body)),
    });

    if (error) {
      throw new Error(`Resend error: ${error.message}`);
    }
    await logSystemEvent({
      event_type: "email.transactional_sent",
      subject_member_id: memberId,
      summary: `Sent fulfillment email to ${recipient.email}`,
      metadata: {
        template: "fulfillment",
        recipient: recipient.email,
        member_id: memberId,
        dinner_id: dinnerId,
      },
    });
  } catch (err) {
    if (options?.throwOnError) throw err;
    console.error("[email] Failed to send fulfillment email:", err);
  }
}

/**
 * Send notification to admin(s) when a new application is submitted.
 */
/**
 * "Prompt for Intro/Ask" — fires 2 days before a dinner for ticketed members
 * who either (a) lack both intro AND ask, or (b) have a stale ask. The cron
 * resolves the situation per recipient and passes it here. Two slugs back
 * one logical email; choose at send time. throwOnError mirrors fulfillment
 * so the cron can retry on next run if a single send fails.
 */
export async function sendPromptIntroAskEmail(
  memberId: string,
  dinnerId: string,
  situation: "missing" | "stale",
  options?: { throwOnError?: boolean }
): Promise<void> {
  const slug =
    situation === "missing" ? "prompt-intro-ask-missing" : "prompt-intro-ask-stale";
  try {
    const admin = createAdminClient("system-internal");

    const recipient = await getRecipient(memberId);
    if (!recipient) {
      const msg = `No primary email for member ${memberId}`;
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const { data: dinner } = await admin
      .from("dinners")
      .select("date, venue, address")
      .eq("id", dinnerId)
      .single();

    if (!dinner) {
      const msg = `Dinner ${dinnerId} not found`;
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const template = await getTemplate(slug);
    if (!template) {
      const msg = `Email template "${slug}" not found`;
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const render = (text: string) =>
      text
        .replace(/\[member\.firstname\]/g, recipient.first_name)
        .replace(/\[dinner\.date\]/g, formatDateFriendly(dinner.date))
        .replace(/\[dinner\.venue\]/g, dinner.venue)
        .replace(/\[dinner\.address\]/g, dinner.address);

    const { error } = await resend.emails.send({
      from: EMAIL_FROM,
      to: recipient.email,
      subject: render(template.subject),
      html: bodyToHtml(render(template.body)),
    });

    if (error) throw new Error(`Resend error: ${error.message}`);

    await logSystemEvent({
      event_type: "email.transactional_sent",
      subject_member_id: memberId,
      summary: `Sent prompt-intro-ask (${situation}) to ${recipient.email}`,
      metadata: {
        template: slug,
        recipient: recipient.email,
        member_id: memberId,
        dinner_id: dinnerId,
        situation,
      },
    });
  } catch (err) {
    if (options?.throwOnError) throw err;
    console.error(`[email] Failed to send ${slug}:`, err);
  }
}

/**
 * Send "applied, didn't convert" nudge — fires from cron 6 days before a dinner
 * to approved applicants who applied between the prior dinner and this one but
 * haven't bought a ticket yet.
 */
export async function sendAppliedDidntConvertEmail(
  memberId: string,
  dinnerId: string,
  options?: { throwOnError?: boolean }
): Promise<void> {
  try {
    const admin = createAdminClient("system-internal");

    const recipient = await getRecipient(memberId);
    if (!recipient) {
      const msg = `No primary email for member ${memberId}`;
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const { data: dinner } = await admin
      .from("dinners")
      .select("date, venue, address")
      .eq("id", dinnerId)
      .single();

    if (!dinner) {
      const msg = `Dinner ${dinnerId} not found`;
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const template = await getTemplate("applied-didnt-convert");
    if (!template) {
      const msg = "applied-didnt-convert template not found";
      if (options?.throwOnError) throw new Error(msg);
      console.error("[email]", msg);
      return;
    }

    const render = (text: string) =>
      text
        .replace(/\[member\.firstname\]/g, recipient.first_name)
        .replace(/\[dinner\.date\]/g, formatDateFriendly(dinner.date))
        .replace(/\[dinner\.venue\]/g, dinner.venue)
        .replace(/\[dinner\.address\]/g, dinner.address);

    const { error } = await resend.emails.send({
      from: EMAIL_FROM,
      to: recipient.email,
      subject: render(template.subject),
      html: bodyToHtml(render(template.body)),
    });
    if (error) throw new Error(`Resend error: ${error.message}`);

    await logSystemEvent({
      event_type: "email.transactional_sent",
      subject_member_id: memberId,
      summary: `Sent applied-didnt-convert email to ${recipient.email}`,
      metadata: {
        template: "applied-didnt-convert",
        recipient: recipient.email,
        member_id: memberId,
        dinner_id: dinnerId,
      },
    });
  } catch (err) {
    if (options?.throwOnError) throw err;
    console.error("[email] Failed to send applied-didnt-convert email:", err);
  }
}

/**
 * Alert the admin that the apply form's spam gate dropped a submission that
 * looks like a real person (valid timing token, human fill time). Carries the
 * full submission so the applicant can be added by hand without re-applying.
 * Failure is logged as error.caught — never silent.
 */
export async function sendSpamBlockedReviewAlert(blocked: {
  reason: string;
  fillMs: number | null;
  submission: Record<string, unknown>;
}): Promise<void> {
  const s = blocked.submission;
  const name = `${s.firstName ?? ""} ${s.lastName ?? ""}`.trim() || "(no name)";
  try {
    const recipients = ["eric@marcoullier.com"];
    const fillSec = blocked.fillMs === null ? "unknown" : `${Math.round(blocked.fillMs / 1000)}s`;
    const lines = [
      `The apply form's spam filter blocked a submission that may be a real person. They were shown the normal thank-you page and were NOT added to the applications queue.`,
      ``,
      `Why it was blocked: ${blocked.reason === "honeypot" ? "the hidden anti-bot field had text in it (often browser autofill)" : blocked.reason}`,
      blocked.reason === "honeypot" ? `Hidden field contained: ${String(s.honeypot ?? "")}` : null,
      `Time spent on the form: ${fillSec}`,
      ``,
      `Name: ${name}`,
      `Email: ${s.email ?? ""}`,
      `Company: ${s.companyName ?? ""}`,
      `Website: ${s.companyWebsite ?? ""}`,
      `LinkedIn: ${s.linkedinProfile ?? ""}`,
      `Type: ${s.attendeeStagetype ?? ""}`,
      s.iAmCeo ? `I am my startup's CEO: ${s.iAmCeo}` : null,
      s.isNotServices ? `Not a services business: ${s.isNotServices}` : null,
      `Gender: ${s.gender ?? ""}`,
      `Race: ${s.race ?? ""}`,
      `Orientation: ${s.orientation ?? ""}`,
      ``,
      `If this is a real applicant, ask them to apply again or add them by hand.`,
    ]
      .filter((l) => l !== null)
      .join("\n");

    await resend.emails.send({
      from: EMAIL_FROM,
      to: recipients,
      subject: `Possible real applicant blocked as spam: ${name}`,
      // Every value here is attacker-controlled (bots hit this path) — escape
      // so submitted text can't inject links or markup into the admin's inbox.
      html: bodyToHtml(escapeHtml(lines)),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      summary: `Sent spam-blocked review alert for ${name}`,
      metadata: { template: "admin-spam-blocked-review", recipient: recipients[0], email: s.email },
    });
  } catch (err) {
    console.error("[email] Failed to send spam-blocked review alert:", err);
    await logSystemEvent({
      event_type: "error.caught",
      summary: `Failed to send spam-blocked review alert for ${name}`,
      metadata: {
        source: "apply-spam-alert",
        cause: err instanceof Error ? err.message : String(err),
        email: s.email,
      },
    });
  }
}

export async function sendNewApplicationNotification(application: {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  companyName: string;
  companyWebsite: string;
  linkedinProfile: string;
  attendeeStagetype: string;
}): Promise<void> {
  try {
    const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || "https://thunderviewceodinners.com").trim();
    const adminUrl = `${siteUrl}/admin/applications/${application.id}`;
    const approveUrl = `${siteUrl}/application-review?token=${encodeURIComponent(
      generateApplicationActionToken(application.id, "approve")
    )}`;
    const rejectUrl = `${siteUrl}/application-review?token=${encodeURIComponent(
      generateApplicationActionToken(application.id, "reject")
    )}`;

    const subject = `New Application: ${application.firstName} ${application.lastName} (${application.companyName})`;
    const bodyText = [
      `New application from ${application.firstName} ${application.lastName} at ${application.companyName}.`,
      ``,
      application.companyWebsite ? `Website: ${application.companyWebsite}` : null,
      application.linkedinProfile ? `LinkedIn: ${application.linkedinProfile}` : null,
      `Email: ${application.email}`,
      `Type: ${application.attendeeStagetype}`,
    ]
      .filter(Boolean)
      .join("\n");

    // Approve / Reject open a confirmation page (no action fires on the link
    // itself — safe from email prefetch); the full record + all other options
    // stay one click away behind "Review Application".
    const approveBtn = `<a href="${approveUrl}" style="display:inline-block;background-color:#2F7A4D;color:#FBF7F0 !important;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:8px;margin:16px 8px 6px 0;">Approve</a>`;
    const rejectBtn = `<a href="${rejectUrl}" style="display:inline-block;background-color:#FBF7F0;color:#9A4A3A !important;text-decoration:none;font-weight:600;font-size:15px;padding:11px 21px;border:1px solid #9A4A3A;border-radius:8px;margin:16px 8px 6px 0;">Reject</a>`;
    const reviewBtn = `<a href="${adminUrl}" style="display:inline-block;background-color:#9A7A5E;color:#FBF7F0 !important;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:8px;margin:16px 0 6px;">Review Application</a>`;
    const ctaHtml = `${approveBtn}${rejectBtn}<br />${reviewBtn}`;

    // Admin is hard-coded (no is_admin column in DB)
    const recipients = ["eric@marcoullier.com"];

    await resend.emails.send({
      from: EMAIL_FROM,
      to: recipients,
      subject,
      html: bodyToHtml(bodyText, ctaHtml),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      summary: `Sent new-application notification for ${application.firstName} ${application.lastName}`,
      metadata: {
        template: "admin-new-application",
        recipient: recipients[0],
        application_id: application.id,
      },
    });
  } catch (err) {
    console.error("[email] Failed to send new application notification:", err);
  }
}

/**
 * Hardcoded venue-tease block (two headlines + two photos) inserted between
 * the editable morning-of template body and Tonight's Attendees. Shared by
 * the real send, the editor's test send, and the editor's on-page preview —
 * what you see in the preview is byte-for-byte what goes out.
 * Swap photos by overwriting the bucket files (URLs stable).
 */
export function morningOfVenueTeaseHtml(): string {
  const imageBase = `${process.env.NEXT_PUBLIC_SUPABASE_URL!.trim()}/storage/v1/object/public/email-images`;
  const headline = (text: string) =>
    `<p style="font-weight:600;margin:24px 0 12px;">${text}</p>`;
  const image = (file: string) =>
    `<img src="${imageBase}/${file}" alt="" width="528" style="display:block;width:100%;max-width:528px;height:auto;border-radius:8px;" />`;
  return (
    headline("It may look a bit suss from the outside…") +
    image("morning-of-venue-outside.jpg") +
    headline("but it’s really amazing inside.") +
    image("morning-of-venue-inside.jpg")
  );
}

/**
 * Send morning-of email to a member (template + attendee section).
 */
export async function sendMorningOfEmail(
  memberEmail: string,
  firstName: string,
  dinnerDate: string,
  venue: string,
  address: string,
  attendeeHtml: string
): Promise<void> {
  try {
    const template = await getTemplate("morning-of");
    if (!template) return;

    const render = (text: string) =>
      text
        .replace(/\[member\.firstname\]/g, firstName)
        .replace(/\[dinner\.date\]/g, formatDateFriendly(dinnerDate))
        .replace(/\[dinner\.venue\]/g, venue)
        .replace(/\[dinner\.address\]/g, address);

    const appendedHtml = `${morningOfVenueTeaseHtml()}<hr style="border:none;border-top:1px solid #E2D7C1;margin:24px 0;"><p style="font-weight:600;margin:0 0 12px;">Tonight\u2019s Attendees</p>${attendeeHtml}`;
    const fullHtml = bodyToHtml(render(template.body), appendedHtml);

    await resend.emails.send({
      from: EMAIL_FROM,
      to: memberEmail,
      subject: render(template.subject),
      html: fullHtml,
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      summary: `Sent morning-of email to ${memberEmail}`,
      metadata: {
        template: "morning-of",
        recipient: memberEmail,
        dinner_date: dinnerDate,
      },
    });
  } catch (err) {
    console.error("[email] Failed to send morning-of email to", memberEmail, err);
  }
}

/**
 * Notify admin of a spam complaint from Resend webhook.
 */
export async function sendComplaintNotification(opts: {
  recipientEmail: string;
  memberName: string | null;
  resendEmailId: string;
  occurredAt: string;
  subject: string | null;
}): Promise<void> {
  try {
    const bodyText = [
      `A spam complaint was received for ${opts.recipientEmail}${opts.memberName ? ` (${opts.memberName})` : ""}.`,
      ``,
      `The member has been automatically opted out of marketing emails.`,
      ``,
      `Resend email ID: ${opts.resendEmailId}`,
      `Subject: ${opts.subject ?? "(unknown)"}`,
      `Occurred: ${opts.occurredAt}`,
    ].join("\n");

    await resend.emails.send({
      from: EMAIL_FROM,
      to: ["eric@marcoullier.com"],
      subject: `Spam complaint: ${opts.recipientEmail}`,
      html: bodyToHtml(bodyText),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      summary: `Sent spam-complaint notification (${opts.recipientEmail})`,
      metadata: {
        template: "admin-complaint-notification",
        recipient: "eric@marcoullier.com",
        about_email: opts.recipientEmail,
        resend_email_id: opts.resendEmailId,
      },
    });
  } catch (err) {
    console.error("[email] Failed to send complaint notification:", err);
  }
}

/**
 * Notify admin when a portal ticket purchase lands. Looks up member name +
 * primary email and dinner date so the message reads like a receipt summary.
 * Failures are swallowed — never block the Stripe webhook on a notification.
 */
export async function sendTicketPurchasedNotification(opts: {
  memberId: string;
  dinnerId: string;
  quantity: number;
  amountPaidDollars: number;
  autoFulfilled: boolean;
  stripeSessionId: string;
}): Promise<void> {
  try {
    const admin = createAdminClient("system-internal");

    const [{ data: member }, { data: dinner }, { data: emailRow }] = await Promise.all([
      admin
        .from("members")
        .select("first_name, last_name")
        .eq("id", opts.memberId)
        .single(),
      admin
        .from("dinners")
        .select("date, venue")
        .eq("id", opts.dinnerId)
        .single(),
      admin
        .from("member_emails")
        .select("email")
        .eq("member_id", opts.memberId)
        .eq("is_primary", true)
        .maybeSingle(),
    ]);

    const memberName = member
      ? `${member.first_name} ${member.last_name}`.trim()
      : "(unknown member)";
    const memberEmail = emailRow?.email ?? "(no primary email)";
    const dinnerDate = dinner?.date ?? "(unknown date)";
    const dinnerVenue = dinner?.venue ?? null;
    const amountDollars = opts.amountPaidDollars.toFixed(2);

    const bodyText = [
      `${memberName} bought ${opts.quantity} ticket${opts.quantity === 1 ? "" : "s"} for the ${dinnerDate}${dinnerVenue ? ` (${dinnerVenue})` : ""} dinner.`,
      ``,
      `Member: ${memberName} <${memberEmail}>`,
      `Dinner: ${dinnerDate}${dinnerVenue ? ` · ${dinnerVenue}` : ""}`,
      `Quantity: ${opts.quantity}`,
      `Amount paid: $${amountDollars}`,
      `Auto-fulfilled (dinner-details email sent): ${opts.autoFulfilled ? "yes" : "no"}`,
      ``,
      `Stripe session: ${opts.stripeSessionId}`,
    ].join("\n");

    await resend.emails.send({
      from: EMAIL_FROM,
      to: ["eric@marcoullier.com"],
      subject: `Ticket sold: ${memberName} · ${dinnerDate}`,
      html: bodyToHtml(bodyText),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      subject_member_id: opts.memberId,
      summary: `Sent ticket-purchased notification (${memberName})`,
      metadata: {
        template: "admin-ticket-purchased-notification",
        recipient: "eric@marcoullier.com",
        member_id: opts.memberId,
        dinner_id: opts.dinnerId,
        quantity: opts.quantity,
        amount_paid_dollars: opts.amountPaidDollars,
        auto_fulfilled: opts.autoFulfilled,
        stripe_session_id: opts.stripeSessionId,
      },
    });
  } catch (err) {
    console.error("[email] Failed to send ticket-purchased notification:", err);
  }
}

/**
 * Notify admin of an email send failure from Resend webhook.
 */
export async function sendSendFailureNotification(opts: {
  recipientEmail: string;
  memberName: string | null;
  resendEmailId: string;
  occurredAt: string;
  subject: string | null;
  errorReason: string | null;
}): Promise<void> {
  try {
    const bodyText = [
      `An email send failure was reported for ${opts.recipientEmail}${opts.memberName ? ` (${opts.memberName})` : ""}.`,
      ``,
      `Resend email ID: ${opts.resendEmailId}`,
      `Subject: ${opts.subject ?? "(unknown)"}`,
      `Occurred: ${opts.occurredAt}`,
      opts.errorReason ? `Error: ${opts.errorReason}` : null,
    ].filter(Boolean).join("\n");

    await resend.emails.send({
      from: EMAIL_FROM,
      to: ["eric@marcoullier.com"],
      subject: `Email send failure: ${opts.recipientEmail}`,
      html: bodyToHtml(bodyText),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      summary: `Sent send-failure notification (${opts.recipientEmail})`,
      metadata: {
        template: "admin-send-failure-notification",
        recipient: "eric@marcoullier.com",
        about_email: opts.recipientEmail,
        resend_email_id: opts.resendEmailId,
      },
    });
  } catch (err) {
    console.error("[email] Failed to send failure notification:", err);
  }
}

/**
 * Admin alert: someone requested a magic link and never made it in.
 *
 * Fired by the login-stalled cron. The point is speed — Eric can reach out
 * while the person is still at their desk trying — so the email leads with
 * who and how to reach them, not with diagnosis.
 */
export async function sendLoginStalledNotification(opts: {
  memberId: string;
  memberName: string;
  email: string;
  requestedAt: string;
  attempts: number;
  origins: string[];
  minutesSince: number;
}): Promise<void> {
  try {
    const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || "https://thunderviewceodinners.com").trim();
    const memberUrl = `${siteUrl}/admin/members/${opts.memberId}`;

    const bodyText = [
      `${opts.memberName} asked for a magic link ${opts.minutesSince} minutes ago and still hasn't gotten in.`,
      ``,
      `Email: ${opts.email}`,
      `First requested: ${opts.requestedAt}`,
      opts.attempts > 1 ? `Attempts: ${opts.attempts}` : null,
      // Requests from a host outside Supabase's redirect allow-list can never
      // complete. If this line shows anything but the live site, that's the bug.
      `Requested from: ${opts.origins.join(", ") || "(unknown)"}`,
      ``,
      `They may have gotten in since this was sent — the portal shows their last login.`,
    ].filter(Boolean).join("\n");

    const viewBtn = `<a href="${memberUrl}" style="display:inline-block;background-color:#9A7A5E;color:#FBF7F0 !important;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:8px;margin:16px 0 6px;">View Member</a>`;

    await resend.emails.send({
      from: EMAIL_FROM,
      to: ["eric@marcoullier.com"],
      subject: `Login stuck: ${opts.memberName}`,
      html: bodyToHtml(bodyText, viewBtn),
    });
    await logSystemEvent({
      event_type: "email.transactional_sent",
      summary: `Sent login-stalled notification for ${opts.memberName}`,
      metadata: {
        template: "admin-login-stalled",
        recipient: "eric@marcoullier.com",
        member_id: opts.memberId,
        about_email: opts.email,
      },
    });
  } catch (err) {
    console.error("[email] Failed to send login-stalled notification:", err);
  }
}
