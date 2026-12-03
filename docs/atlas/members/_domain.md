---
title: Members
why: Approved people need one durable identity across many email addresses, applications, and years of standing — and every outbound system needs to know exactly which segment each person is in.
what: A members table that is the single source of current standing (multi-email, soft-delete only), with every member landing in exactly one stage bucket for segmentation.
status: live
---

## How

Three-table model: `applications` (vetting events, forever), `members`
(current standing), `tickets` (paid entry). Members are never row-deleted —
`kicked_out` is the soft delete.

Multi-email via `member_emails`: auth, ticket matching, and application
matching all look up against EVERY address (`findMemberByAnyEmail`,
`src/lib/member-lookup.ts`). Primary = email on the most recent approved
application; hard bounce on primary auto-promotes the most recent active
secondary (`swap_primary_email` RPC). Every address needs its own
`auth.users` row (`ensureAuthUsersForMember`) or magic-link login fails.
The inverse holds too: deleting an address removes its login
(`removeAuthUserForEmail` → `delete_auth_user_by_email` RPC, refuses while
the email is on any member), signing out every browser using it. Anyone
still signed in under a non-member email who hits `/portal` is signed out by
the proxy and sent to `/login?notice=not_member` with an explanation
(`auth.non_member_signed_out`, System feed).

Login: the emailed link opens a "Sign in" page (`/auth/sign-in`); the login
only happens when the member presses the button (POST to `/auth/confirm`).
Page greets the member by first name ("Heya, Joe!"), looked up from the
email on the link.
Opening the link alone never logs anyone in.

Segmentation is the stage ladder (`computeStageForMember`,
`src/lib/member-stage.ts`): 9 buckets, first match wins — team → opted_out →
bounced → has_ticket → not_this_one → investors → attended → approved.
Consumed by the mail-merge audience engine.

Profile text (intro/ask/give) is AI-summarized on save into `*_short`
columns for the directory (`src/lib/summarize-profile.ts`, failures logged
and swallowed — the save always completes).

## Decisions

- **2026-05-08** — Directory shorts AI-generated on save; 60-char hard clamp
  dropped same day (truncated mid-word, worse than long). (67918c0, f39bb95)
- **2026-05-18** — Hard bounce on primary auto-promotes a secondary; manual
  bounce path added for non-webhook bounces. (136c06f)
- **2026-07-13** — Streak integration ripped out (subscription cancelled;
  mail merges replaced it). `streak_box_key` columns remain as dead data —
  don't build on them. (3b3ec54)
- **2026-08-01** — Admin delete of a member email is a hard DELETE;
  `email_events.member_email_id` went `ON DELETE SET NULL` so events survive.
  Deleting a bounced address forgets the suppression. (913e951)

- **2026-11-17** — Magic link opens a "Sign in" button page instead of
  logging in on open. Corporate link scanners (Microsoft Defender Safe Links)
  open every emailed link first and spent the single-use login before the
  member could; Joe Bonnell looped login→link→login 3 times on 2026-11-16.
  Supabase's own documented fix. Considered and rejected: widening the 60s
  failed-login suppression (only affects logging, never let anyone in) and a
  home-built reusable link (bigger rewrite for the same result).
- **2026-12-03** — Deleted emails lose their login; signed-in non-members
  are signed out with a message. John Blakie's old swiftforge.ai address was
  removed from his record 2026-09-01 but stayed signed in on Safari; the
  proxy bounced `/portal` to `/` and `/login` bounced him back to `/portal`,
  so every click "did nothing" for three months. Deleting the login (not
  just its sessions) because an address on no member has no reason to log in.

## Graveyard

- **Filtering `member_emails` by `is_primary = true` in auth contexts** — the
  canonical bug shape; silently breaks login via secondary address. Use
  `findMemberByAnyEmail` always.
- **Inferring audience size from the "~40-member" program figure** — the
  marketing audience is ~10x the dinner community; query, never infer.
