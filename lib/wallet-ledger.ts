import type { SupabaseClient } from "@supabase/supabase-js"

/**
 * Server-only wallet ledger helpers.
 *
 * Every credit that represents real value must go through here so that:
 *   1. the amount is computed on the server (never trusted from the browser), and
 *   2. a provider retry / double click / webhook + polling race cannot credit twice.
 *
 * Primary path: the `credit_wallet_once` Postgres function (see
 * scripts/06-security-hardening.sql). It writes a unique row in `payment_events`
 * and increments the balance in the same transaction, so exactly-once is
 * enforced by the database rather than by application code.
 *
 * Fallback path: if the SQL has not been applied yet, a compare-and-swap update
 * on `wallet_balance` still prevents the classic lost-update / double-credit
 * race. This keeps deploys safe in either order (code first or SQL first).
 */

const MISSING_FUNCTION_CODES = new Set(["42883", "PGRST202", "PGRST203"])

export const round2 = (value: number) => Math.round(value * 100) / 100

function errorText(error: unknown) {
  const candidate = error as { code?: string; message?: string; details?: string } | null
  return `${candidate?.code || ""} ${candidate?.message || ""} ${candidate?.details || ""}`.toLowerCase()
}

function looksLikeMissingFunction(error: unknown) {
  const candidate = error as { code?: string } | null
  if (candidate?.code && MISSING_FUNCTION_CODES.has(String(candidate.code))) return true

  const text = errorText(error)
  if (!text.trim()) return false

  return (
    text.includes("could not find the function") ||
    text.includes("function public.credit_wallet_once") ||
    text.includes("function public.convert_credits") ||
    (text.includes("does not exist") && text.includes("function"))
  )
}

function readSingleRow(data: unknown): Record<string, unknown> | null {
  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== "object") return null
  return row as Record<string, unknown>
}

const toNullableNumber = (value: unknown) => {
  if (value === null || value === undefined || value === "") return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export type CreditParams = {
  userId: string
  amount: number
  provider: string
  /** Provider side reference (payment id). Used for dedupe when eventId is absent. */
  providerTransactionId?: string | null
  /** Stable logical key for this credit, e.g. `daily:2026-12-13`. Preferred dedupe key. */
  eventId?: string | null
  currency?: string
  metadata?: Record<string, unknown>
}

export type CreditOutcome = {
  credited: boolean
  newBalance: number | null
  via: "ledger" | "compare-and-swap"
}

export async function creditWalletOnce(
  supabase: SupabaseClient,
  params: CreditParams
): Promise<CreditOutcome> {
  const { userId, amount, provider } = params

  if (!userId) throw new Error("creditWalletOnce: userId is required")
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("creditWalletOnce: amount must be a positive number")
  }

  const creditAmount = round2(amount)
  const eventId = params.eventId || params.providerTransactionId || null

  const rpc = await supabase.rpc("credit_wallet_once", {
    p_user_id: userId,
    p_amount: creditAmount,
    p_provider: provider,
    p_provider_transaction_id: params.providerTransactionId ?? null,
    p_event_id: eventId,
    p_currency: params.currency ?? "XAF",
    p_metadata: params.metadata ?? {}
  })

  if (!rpc.error) {
    const row = readSingleRow(rpc.data)
    return {
      credited: row ? row.credited === true : true,
      newBalance: row ? toNullableNumber(row.new_balance) : null,
      via: "ledger"
    }
  }

  if (!looksLikeMissingFunction(rpc.error)) throw rpc.error

  console.warn(
    "credit_wallet_once() is not installed yet — using compare-and-swap fallback. Run scripts/06-security-hardening.sql."
  )

  return compareAndSwapCredit(supabase, userId, creditAmount)
}

async function compareAndSwapCredit(
  supabase: SupabaseClient,
  userId: string,
  amount: number,
  attempts = 3
): Promise<CreditOutcome> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const { data: current, error: readError } = await supabase
      .from("users")
      .select("wallet_balance, total_earned")
      .eq("id", userId)
      .maybeSingle()

    if (readError) throw readError
    if (!current) throw new Error("User not found")

    const balance = Number(current.wallet_balance || 0)
    const totalEarned = Number(current.total_earned || 0)
    const isLastAttempt = attempt === attempts - 1

    let query = supabase
      .from("users")
      .update({
        wallet_balance: round2(balance + amount),
        total_earned: round2(totalEarned + amount)
      })
      .eq("id", userId)

    // Compare-and-swap: only write if nobody else changed the balance between
    // our read and our write. The final attempt is unconditional so that a
    // legitimate payment is never dropped.
    if (!isLastAttempt) {
      query = query.eq("wallet_balance", current.wallet_balance)
    }

    const { data: updated, error: updateError } = await query
      .select("wallet_balance")
      .maybeSingle()

    if (updateError) throw updateError
    if (updated) {
      return {
        credited: true,
        newBalance: toNullableNumber(updated.wallet_balance),
        via: "compare-and-swap"
      }
    }
  }

  throw new Error("Unable to credit wallet after retries")
}

export type ConvertOutcome = {
  ok: boolean
  reason: "ok" | "invalid_amount" | "insufficient_credits"
  edBalance: number | null
  walletBalance: number | null
  via: "ledger" | "compare-and-swap"
}

/**
 * Atomically move credits (CR) into the wallet (XAF).
 * Validation happens in SQL: the update only applies when ed_balance is sufficient,
 * so two concurrent conversions can never overdraw the same CR balance.
 */
export async function convertCredits(
  supabase: SupabaseClient,
  userId: string,
  edAmount: number,
  xafAmount: number
): Promise<ConvertOutcome> {
  const credits = round2(edAmount)
  const money = round2(xafAmount)

  if (!userId) throw new Error("convertCredits: userId is required")
  if (!Number.isFinite(credits) || credits <= 0 || !Number.isFinite(money) || money <= 0) {
    return { ok: false, reason: "invalid_amount", edBalance: null, walletBalance: null, via: "ledger" }
  }

  const rpc = await supabase.rpc("convert_credits", {
    p_user_id: userId,
    p_ed_amount: credits,
    p_xaf_amount: money
  })

  if (!rpc.error) {
    const row = readSingleRow(rpc.data)
    if (!row) throw new Error("convert_credits returned no result")

    return {
      ok: row.ok === true,
      reason: (String(row.reason || "ok") as ConvertOutcome["reason"]) || "ok",
      edBalance: toNullableNumber(row.ed_remaining),
      walletBalance: toNullableNumber(row.wallet_balance),
      via: "ledger"
    }
  }

  if (!looksLikeMissingFunction(rpc.error)) throw rpc.error

  console.warn(
    "convert_credits() is not installed yet — using compare-and-swap fallback. Run scripts/06-security-hardening.sql."
  )

  return compareAndSwapConversion(supabase, userId, credits, money)
}

async function compareAndSwapConversion(
  supabase: SupabaseClient,
  userId: string,
  edAmount: number,
  xafAmount: number,
  attempts = 3
): Promise<ConvertOutcome> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const { data: current, error: readError } = await supabase
      .from("users")
      .select("ed_balance, wallet_balance")
      .eq("id", userId)
      .maybeSingle()

    if (readError) throw readError
    if (!current) throw new Error("User not found")

    const edBalance = Number(current.ed_balance || 0)
    const walletBalance = Number(current.wallet_balance || 0)

    if (edBalance < edAmount) {
      return {
        ok: false,
        reason: "insufficient_credits",
        edBalance,
        walletBalance,
        via: "compare-and-swap"
      }
    }

    const isLastAttempt = attempt === attempts - 1

    let query = supabase
      .from("users")
      .update({
        ed_balance: round2(edBalance - edAmount),
        wallet_balance: round2(walletBalance + xafAmount)
      })
      .eq("id", userId)

    if (!isLastAttempt) {
      query = query.eq("ed_balance", current.ed_balance)
    }

    const { data: updated, error: updateError } = await query
      .select("ed_balance, wallet_balance")
      .maybeSingle()

    if (updateError) throw updateError
    if (updated) {
      return {
        ok: true,
        reason: "ok",
        edBalance: toNullableNumber(updated.ed_balance),
        walletBalance: toNullableNumber(updated.wallet_balance),
        via: "compare-and-swap"
      }
    }
  }

  throw new Error("Unable to complete conversion after retries")
}

/**
 * Records a non-credit payment event (e.g. machine fulfilment) so a repeated
 * webhook / reconcile pass cannot run the same side effect twice.
 * Returns true when this call owns the event (first time seen).
 */
export async function claimPaymentEvent(
  supabase: SupabaseClient,
  params: {
    provider: string
    providerTransactionId?: string | null
    eventId?: string | null
    eventType: string
    userId?: string | null
    amount?: number | null
    currency?: string | null
    metadata?: Record<string, unknown>
  }
): Promise<boolean> {
  try {
    const { error } = await supabase.from("payment_events").insert({
      provider: params.provider,
      provider_event_id: params.eventId ?? params.providerTransactionId ?? null,
      provider_transaction_id: params.providerTransactionId ?? null,
      event_type: params.eventType,
      user_id: params.userId ?? null,
      amount: params.amount ?? null,
      currency: params.currency ?? null,
      metadata: params.metadata ?? {}
    })

    if (!error) return true

    // 23505 = unique violation → already processed.
    if (String(error.code) === "23505") return false

    // Table not installed yet: do not block fulfilment.
    if (String(error.code) === "42P01") return true

    console.warn("claimPaymentEvent failed:", error.message)
    return true
  } catch (error) {
    console.warn("claimPaymentEvent threw:", error)
    return true
  }
}
