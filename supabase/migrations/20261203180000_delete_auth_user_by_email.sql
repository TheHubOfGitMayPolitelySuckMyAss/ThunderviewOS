-- Remove the login (auth.users row) for an email that is no longer on any
-- member. Deleting the auth user cascades to auth.sessions, so every browser
-- signed in under that address is logged out at once.
--
-- Why: deleting a member_emails row used to leave its login alive. John
-- Blakie's old address stayed signed in on Safari for three months after it
-- was removed from his record (2026-09-01 → 2026-12-03); the proxy saw a
-- signed-in non-member and silently bounced every portal click to "/".
--
-- Refuses (returns NULL, deletes nothing) while the email is still on any
-- member, so it can never lock out a current member. service_role only.
CREATE OR REPLACE FUNCTION public.delete_auth_user_by_email(p_email text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.member_emails WHERE email = lower(p_email)) THEN
    RETURN NULL;
  END IF;

  DELETE FROM auth.users
  WHERE lower(email) = lower(p_email)
  RETURNING id INTO v_user_id;

  RETURN v_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_auth_user_by_email(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_auth_user_by_email(text) TO service_role;
