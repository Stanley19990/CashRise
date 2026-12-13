-- ============================================================================
-- CashRise 07 - column-level UPDATE grants on public.users
-- ============================================================================
-- Run this AFTER the hardened app code is deployed (or together with 06).
--
-- Why: the policy `"Users can update own profile"` is row-scoped only
-- (`USING (auth.uid() = id)`), so any signed-in user can PATCH their own row
-- with the public anon key - including wallet_balance, ed_balance,
-- verification_status and total_earned. That is the single biggest money hole
-- in the project.
--
-- What this does:
--   1. Revokes table-level UPDATE on public.users from anon + authenticated.
--   2. Grants UPDATE only on the columns a real profile form needs.
--
-- Nothing is dropped, no data is migrated, no role is changed. The rows stay
-- exactly where they are and every user keeps their account. Only the set of
-- columns the browser may write becomes smaller. All balance, verification and
-- earnings writes now go through service-role API routes, which are not
-- affected by these grants.
--
-- Safe to re-run.
-- ============================================================================

BEGIN;

REVOKE UPDATE ON TABLE public.users FROM anon;
REVOKE UPDATE ON TABLE public.users FROM authenticated;

-- Profile fields a user is allowed to edit themselves.
GRANT UPDATE (
  full_name,
  phone,
  country,
  "preferredLanguage",
  "lastCurrencyUpdate",
  avatar_url,
  referral_code
) ON TABLE public.users TO authenticated;

COMMIT;

-- ----------------------------------------------------------------------------
-- Sanity checks (read-only). Run these after the statements above.
-- ----------------------------------------------------------------------------
-- 1) Which columns can `authenticated` update now?
--    Expect ONLY the seven column names above, never wallet_balance.
SELECT column_name, privilege_type
FROM information_schema.column_privileges
WHERE table_schema = 'public'
  AND table_name = 'users'
  AND grantee = 'authenticated'
  AND privilege_type = 'UPDATE'
ORDER BY column_name;

-- 2) Confirm the table-level grant is gone.
--    Expect no row for UPDATE / authenticated.
SELECT grantee, privilege_type
FROM information_schema.table_privileges
WHERE table_schema = 'public'
  AND table_name = 'users'
  AND grantee IN ('anon', 'authenticated')
ORDER BY grantee, privilege_type;

-- ----------------------------------------------------------------------------
-- Rollback (only if you must re-open self-service profile writes):
--   GRANT UPDATE ON TABLE public.users TO authenticated;
-- Leaving this closed is strongly recommended.
-- ----------------------------------------------------------------------------
