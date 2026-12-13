# CashRise deploy runbook — money hardening rollout

This is the operational companion to `scripts/06-security-hardening.sql` and
`scripts/07-users-column-grants.sql`. Read it fully before running either file.

The code now writes balances, machines, verification and admin money only from
server routes (service role). The SQL removes the browser's ability to write
those tables directly. **Deploy the code first, then run SQL.** Running 07
before the deploy breaks profile saves and every balance mutation for all users.

---

## 0. Pre-flight

- [ ] `npx tsc --noEmit` passes.
- [ ] `npm run build` passes.
- [ ] You have a database backup / snapshot (Supabase dashboard → Database → Backups).
- [ ] You can log in as a normal test user **and** as an admin test account.
- [ ] Futurapay is in sandbox mode for the smoke test (`FUTURAPAY_ENV=sandbox`).

## 1. Environment variables

Set these in the hosting provider (Vercel → Project → Settings → Environment
Variables). Names are read directly from `process.env`; do not rename them.

| Variable | Used by | Notes |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | client + server | Public. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | client | Public. RLS still applies. |
| `SUPABASE_SERVICE_ROLE_KEY` | all `/api/*` money routes | **Server only. Never expose.** |
| `ADMIN_EMAILS` | `lib/auth-admin.ts` | Comma-separated allow-list. This is the only admin source now; `NEXT_PUBLIC_ADMIN_EMAILS` is no longer read. |
| `CRON_SECRET` | `/api/cron/reconcile-payments` | Random 32+ byte string. Vercel Cron sends it automatically as `Authorization: Bearer <CRON_SECRET>`. |
| `FUTURAPAY_MERCHANT_KEY` | initiate route | |
| `FUTURAPAY_SITE_ID` | initiate + status verify | |
| `FUTURAPAY_API_KEY` | initiate + status verify | |
| `FUTURAPAY_ENV` | initiate route | `sandbox` or `production`. Anything else is treated as production. |
| `FUTURAPAY_WEBHOOK_SECRET` | webhook | When set, a present-but-wrong `x-futurapay-signature` is rejected with 401. |
| `FAPSHI_API_USER` / `FAPSHI_API_KEY` | direct-pay + repair + reconcile | |
| `FAPSHI_BASE_URL` | direct-pay + status verify | Optional; defaults to `https://live.fapshi.com`. |

Remove `NEXT_PUBLIC_ADMIN_EMAILS` from the hosting environment after deploying.
Leaving it set is harmless for the server, but it should not be needed anywhere.

## 2. Deploy the application

1. Merge/push the release commit.
2. Wait for the build to finish and the deployment to become healthy.
3. Confirm the cron job exists (Vercel → Project → Cron Jobs). `vercel.json`
   schedules `/api/cron/reconcile-payments` every 5 minutes.

## 3. Smoke test **before** touching SQL

Use a normal test account unless stated otherwise.

1. **Login / session** — sign in, refresh, sign out.
2. **Profile** — `/profile/edit`: change name, phone, country; save; reload.
3. **Machine purchase (Futurapay sandbox)** — buy the cheapest machine with a
   sandbox card. Confirm:
   - checkout iframe is reachable,
   - status polling reaches `completed`,
   - exactly one `user_machines` row is created,
   - `transactions` has one `machine_purchase` row for the correct price.
4. **Mining** — start the machine, wait for the claim window, claim once; then
   immediately claim again and confirm the second call is rejected.
5. **Convert** — convert 10 CR and confirm `ed_balance` decreases by 10 while
   `wallet_balance` increases by 600 XAF.
6. **Social bonus** — complete the social task once; reload and confirm the
   bonus cannot be claimed a second time.
7. **Withdrawal request** — request a small withdrawal; confirm it appears in
   the admin withdrawals table and the balance is debited once.
8. **Admin** — sign in at `/admin/login` with an `ADMIN_EMAILS` account; load
   `/api/admin/me`, wallet, withdrawals; perform a small admin wallet credit and
   withdrawal in test data.
9. **Repair** — call `POST /api/machines/repair`; expect `checked: 0` or only
   verified purchases to be touched.
10. **Cron** — call `GET /api/cron/reconcile-payments` with
    `Authorization: Bearer $CRON_SECRET`; expect `success: true`.

If any step fails, **stop and roll back the deploy**. Do not run the SQL.

## 4. Apply SQL 06

Supabase → SQL Editor → paste `scripts/06-security-hardening.sql` → run.

It is additive and re-runnable:

- creates `payment_events` and the `credit_wallet_once` / `convert_credits`
  functions,
- enables RLS and revokes browser writes on `transactions`, `user_machines`,
  `earnings`, `referrals`, `admin_wallet`, `admin_transactions`,
- adds guarded unique indexes for provider retries.

Verify:

```sql
select tablename, rowsecurity
from pg_tables
where schemaname = 'public'
  and tablename in ('transactions','user_machines','earnings','referrals','admin_wallet','admin_transactions');
```

All six rows must be `true`.

## 5. Apply SQL 07

Supabase → SQL Editor → paste `scripts/07-users-column-grants.sql` → run.

This removes table-level `UPDATE` on `public.users` for `anon` and
`authenticated`, then grants `UPDATE` on only:

`full_name, phone, country, "preferredLanguage", "lastCurrencyUpdate", avatar_url, referral_code`

The file ends with two read-only sanity queries. Expected result of query 1 is
exactly those seven columns and **no** `wallet_balance`, `ed_balance`,
`total_earned` or `verification_status`. Expected result of query 2 is no
`UPDATE` row for `authenticated`.

## 6. Post-SQL verification

Repeat the smoke test, paying special attention to:

- profile save still works (column grants),
- machine purchase + claim still credit once (service role bypasses RLS),
- no `permission denied for table transactions` errors in logs,
- `payment_events` gains one row per successful money movement.

Check the Next.js/server logs for `42501` (insufficient privilege) errors. Any
occurrence means a browser write path was missed — fix the code, do not widen
the grants.

## 7. Rollback

**Code:** revert the release commit and redeploy.

**SQL 06:** it is additive; no rollback is required to keep the app running.
If you must remove the ledger functions, drop them only after the old code is
live and no route calls them.

**SQL 07:** re-open self-service profile writes only if the API routes are down:

```sql
grant update on table public.users to authenticated;
```

Leaving 07 in place is strongly recommended. Do not re-grant table-level update
while the old client code is gone; it is the main money-write hole.

## 8. Notes / known limitations

- `withdrawals` has no `processed_by` column; admin processing stores the actor
  in the transaction metadata instead.
- `users.country` is `jsonb`. Server routes write an object, not a string.
- Futurapay webhook bodies are never trusted: a valid signature only avoids the
  401; the transaction is always re-verified with the provider before credit.
- Reconciliation requires `CRON_SECRET` to be set. Without it, only an admin
  session can trigger the endpoint manually.
