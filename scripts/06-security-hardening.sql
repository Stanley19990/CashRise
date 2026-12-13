-- ============================================================================
-- CashRise migration 06 — security hardening (additive, safe for live data)
-- ============================================================================
-- WHAT THIS DOES
--   * Creates the `payment_events` ledger + `credit_wallet_once` and
--     `convert_credits` functions (exactly-once money movement).
--   * Turns on Row Level Security for `transactions`, `admin_wallet` and
--     `admin_transactions` (they had NO RLS at all).
--   * Removes the policies that let users insert machines / earnings directly.
--   * Adds WITH CHECK to the `users` update policy.
--   * Adds guarded unique indexes so provider retries cannot duplicate rows.
--
-- WHAT THIS DOES NOT DO
--   * No role is created, dropped or altered.
--   * No column is dropped, renamed or retyped.
--   * No existing row is deleted or rewritten.
--   * Withdrawals are untouched (deferred).
--
-- ORDER OF OPERATIONS (both orders are safe because the app has fallbacks):
--   Option A: run this file, then deploy the new code.
--   Option B: deploy the new code, then run this file.
--   Then run 07-users-column-grants.sql AFTER the new code is live.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Payment event ledger — one row per money movement, enforced unique.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_events (
  id                      bigserial PRIMARY KEY,
  provider                text NOT NULL,
  provider_event_id       text,
  provider_transaction_id text,
  event_type              text NOT NULL,
  user_id                 uuid REFERENCES public.users(id) ON DELETE SET NULL,
  amount                  numeric(12,2),
  currency                text,
  metadata                jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_events_user_created
  ON public.payment_events (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_events_provider_tx
  ON public.payment_events (provider, provider_transaction_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_events_unique_event
  ON public.payment_events (provider, provider_event_id)
  WHERE provider_event_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_events_unique_tx_event
  ON public.payment_events (provider, provider_transaction_id, event_type)
  WHERE provider_transaction_id IS NOT NULL;

ALTER TABLE public.payment_events ENABLE ROW LEVEL SECURITY;
-- No policies on purpose: only the service role (server) may touch this table.
REVOKE ALL ON TABLE public.payment_events FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.payment_events_id_seq FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. credit_wallet_once() — the only sanctioned way to add money to a wallet.
--    Idempotent: the unique payment_events row is inserted first and the
--    balance update happens in the same transaction. A retry returns
--    credited = false instead of crediting twice.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.credit_wallet_once(
  p_user_id uuid,
  p_amount numeric,
  p_provider text,
  p_provider_transaction_id text DEFAULT NULL,
  p_event_id text DEFAULT NULL,
  p_currency text DEFAULT 'XAF',
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS TABLE (credited boolean, new_balance numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows    integer := 0;
  v_balance numeric;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'credit_wallet_once: p_user_id is required';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'credit_wallet_once: p_amount must be positive';
  END IF;

  IF p_provider IS NULL OR length(trim(p_provider)) = 0 THEN
    RAISE EXCEPTION 'credit_wallet_once: p_provider is required';
  END IF;

  INSERT INTO public.payment_events (
    provider, provider_event_id, provider_transaction_id,
    event_type, user_id, amount, currency, metadata
  )
  VALUES (
    p_provider,
    COALESCE(p_event_id, p_provider_transaction_id),
    p_provider_transaction_id,
    'wallet_credit',
    p_user_id,
    p_amount,
    COALESCE(p_currency, 'XAF'),
    COALESCE(p_metadata, '{}'::jsonb)
  )
  ON CONFLICT DO NOTHING;

  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows = 0 THEN
    -- Already processed. Report the current balance without changing it.
    SELECT u.wallet_balance INTO v_balance
    FROM public.users u
    WHERE u.id = p_user_id;

    RETURN QUERY SELECT false, COALESCE(v_balance, 0);
    RETURN;
  END IF;

  UPDATE public.users u
     SET wallet_balance = COALESCE(u.wallet_balance, 0) + p_amount,
         total_earned   = COALESCE(u.total_earned, 0) + GREATEST(p_amount, 0),
         updated_at     = now()
   WHERE u.id = p_user_id
  RETURNING u.wallet_balance INTO v_balance;

  RETURN QUERY SELECT true, COALESCE(v_balance, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.credit_wallet_once(uuid, numeric, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_wallet_once(uuid, numeric, text, text, text, text, jsonb) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. convert_credits() — atomic CR -> XAF conversion.
--    Single UPDATE with a guard on ed_balance, so concurrent conversions can
--    never overdraw the same credit balance.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.convert_credits(
  p_user_id uuid,
  p_ed_amount numeric,
  p_xaf_amount numeric
)
RETURNS TABLE (ok boolean, reason text, ed_remaining numeric, wallet_balance numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ed     numeric;
  v_wallet numeric;
BEGIN
  IF p_user_id IS NULL
     OR p_ed_amount IS NULL OR p_ed_amount <= 0
     OR p_xaf_amount IS NULL OR p_xaf_amount <= 0 THEN
    RETURN QUERY SELECT false, 'invalid_amount'::text, NULL::numeric, NULL::numeric;
    RETURN;
  END IF;

  UPDATE public.users u
     SET ed_balance     = COALESCE(u.ed_balance, 0) - p_ed_amount,
         wallet_balance = COALESCE(u.wallet_balance, 0) + p_xaf_amount,
         updated_at     = now()
   WHERE u.id = p_user_id
     AND COALESCE(u.ed_balance, 0) >= p_ed_amount
  RETURNING u.ed_balance, u.wallet_balance INTO v_ed, v_wallet;

  IF NOT FOUND THEN
    SELECT u.ed_balance, u.wallet_balance INTO v_ed, v_wallet
    FROM public.users u
    WHERE u.id = p_user_id;

    RETURN QUERY SELECT false, 'insufficient_credits'::text, v_ed, v_wallet;
    RETURN;
  END IF;

  RETURN QUERY SELECT true, 'ok'::text, v_ed, v_wallet;
END;
$$;

REVOKE ALL ON FUNCTION public.convert_credits(uuid, numeric, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.convert_credits(uuid, numeric, numeric) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. transactions — had NO row level security anywhere.
--    Users read their own ledger; nobody writes it from the browser.
-- ----------------------------------------------------------------------------
ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own transactions" ON public.transactions;
CREATE POLICY "Users can view own transactions"
  ON public.transactions
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

REVOKE INSERT, UPDATE, DELETE ON TABLE public.transactions FROM anon, authenticated;
GRANT SELECT ON TABLE public.transactions TO authenticated;

-- Provider retries must not create duplicate ledger rows.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.transactions
    WHERE provider_transaction_id IS NOT NULL
    GROUP BY provider, provider_transaction_id
    HAVING count(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_provider_tx_unique
      ON public.transactions (provider, provider_transaction_id)
      WHERE provider_transaction_id IS NOT NULL;
  ELSE
    RAISE NOTICE 'Skipped idx_transactions_provider_tx_unique: duplicate provider_transaction_id rows exist. Clean them up, then re-run.';
  END IF;
END $$;

-- Speeds up the reconciliation sweep (pending payments only).
CREATE INDEX IF NOT EXISTS idx_transactions_pending_sweep
  ON public.transactions (provider, created_at)
  WHERE status = 'pending';

-- ----------------------------------------------------------------------------
-- 5. admin_wallet / admin_transactions — platform revenue was readable AND
--    writable with the public anon key. Locked to the service role only.
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.admin_wallet') IS NOT NULL THEN
    ALTER TABLE public.admin_wallet ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.admin_wallet FROM anon, authenticated;
  END IF;

  IF to_regclass('public.admin_transactions') IS NOT NULL THEN
    ALTER TABLE public.admin_transactions ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.admin_transactions FROM anon, authenticated;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. user_machines — users could insert free machines and swap
--    machine_type_id to a more expensive one. Read-only for users now;
--    activation happens only through the service role.
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can insert own machines" ON public.user_machines;
DROP POLICY IF EXISTS "Users can update own machines" ON public.user_machines;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.user_machines FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- 7. earnings / referrals — "WITH CHECK (true)" let any logged-in user insert
--    arbitrary earnings and fake referrals (leaderboards, achievements,
--    referral bonuses). Service role only.
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "System can insert earnings" ON public.earnings;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.earnings FROM anon, authenticated;

DROP POLICY IF EXISTS "System can insert referrals" ON public.referrals;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.referrals FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- 8. users — keep profile self-service, but block row re-assignment.
--    (Column-level lockdown lives in 07-users-column-grants.sql.)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can update own profile" ON public.users;
CREATE POLICY "Users can update own profile"
  ON public.users
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);

-- ----------------------------------------------------------------------------
-- 9. Verify. Expect: transactions / admin_wallet / admin_transactions = true,
--    and NO insert/update policies on user_machines / earnings.
-- ----------------------------------------------------------------------------
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('transactions', 'admin_wallet', 'admin_transactions', 'payment_events', 'user_machines', 'earnings', 'referrals', 'users')
ORDER BY tablename;

SELECT tablename, policyname, cmd
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('transactions', 'user_machines', 'earnings', 'referrals', 'users')
ORDER BY tablename, cmd, policyname;
