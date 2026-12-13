import { NextRequest, NextResponse } from "next/server"
import { createServiceClient } from "@/lib/server-auth"
import { verifyAdminAuth } from "@/lib/auth-admin"
import { fulfillMachinePurchase } from "@/lib/payment-fulfillment"
import { creditWalletOnce } from "@/lib/wallet-ledger"
import { verifyFapshiPayment, verifyFuturapayPayment } from "@/lib/payment-verification"
import { convertToXAF } from "@/lib/currency"

export const runtime = "nodejs"
export const maxDuration = 60

const BATCH_SIZE = 20
const CONCURRENCY = 5
const MIN_AGE_MS = 2 * 60 * 1000

type PendingTransaction = {
  id: string
  user_id: string
  amount: number | null
  type: string | null
  status: string | null
  external_id: string | null
  provider: string | null
  provider_transaction_id: string | null
  fapshi_trans_id: string | null
  metadata: Record<string, any> | null
  created_at: string | null
}

async function settleOne(supabase: ReturnType<typeof createServiceClient>, transaction: PendingTransaction) {
  const provider = String(transaction.provider || "").toLowerCase()
  const metadata = transaction.metadata || {}

  const reference =
    provider === "fapshi"
      ? transaction.fapshi_trans_id || transaction.provider_transaction_id
      : transaction.external_id

  if (!reference) return { id: transaction.id, outcome: "skipped", reason: "missing_reference" }

  const verification =
    provider === "fapshi"
      ? await verifyFapshiPayment(String(reference))
      : await verifyFuturapayPayment(String(reference))

  if (verification.status === "pending" || verification.status === "unknown") {
    return { id: transaction.id, outcome: "still_pending" }
  }

  if (verification.status === "failed") {
    await supabase
      .from("transactions")
      .update({
        status: "failed",
        updated_at: new Date().toISOString(),
        metadata: {
          ...metadata,
          reconciled_at: new Date().toISOString(),
          reconcile_status: verification.rawStatus
        }
      })
      .eq("id", transaction.id)

    return { id: transaction.id, outcome: "failed" }
  }

  let credited = false

  if (transaction.type === "machine_purchase") {
    await fulfillMachinePurchase(supabase, transaction)
  } else {
    const transactionAmountXAF = Math.abs(Number(transaction.amount || 0))
    const providerAmountXAF =
      verification.amount !== null
        ? convertToXAF(verification.amount, (verification.currency || metadata.local_currency || "XAF").toUpperCase())
        : null

    const creditAmountXAF =
      providerAmountXAF !== null && transactionAmountXAF > 0
        ? Math.min(providerAmountXAF, transactionAmountXAF)
        : transactionAmountXAF

    if (creditAmountXAF > 0) {
      const outcome = await creditWalletOnce(supabase, {
        userId: transaction.user_id,
        amount: creditAmountXAF,
        provider,
        providerTransactionId: verification.providerTransactionId || String(reference),
        eventId: `${provider}:${verification.providerTransactionId || reference}`,
        currency: "XAF",
        metadata: {
          transaction_id: transaction.id,
          external_id: transaction.external_id,
          source: "reconcile_cron"
        }
      })
      credited = outcome.credited
    }
  }

  await supabase
    .from("transactions")
    .update({
      status: "completed",
      provider_transaction_id: verification.providerTransactionId || transaction.provider_transaction_id,
      updated_at: new Date().toISOString(),
      metadata: {
        ...metadata,
        futurapay_wallet_credited: provider === "futurapay" ? true : metadata.futurapay_wallet_credited,
        reconciled_at: new Date().toISOString(),
        reconcile_status: verification.rawStatus
      }
    })
    .eq("id", transaction.id)

  return { id: transaction.id, outcome: "completed", credited }
}

/**
 * Sweeps abandoned pending payments and settles them with the provider.
 *
 * This is the safety net that makes "no failed payments" real: if the user
 * closes the checkout, loses network, or the webhook never arrives, this job
 * still credits the wallet / activates the machine. Every settlement goes
 * through the idempotent ledger, so overlapping runs are harmless.
 *
 * Auth: `Authorization: Bearer $CRON_SECRET` (Vercel Cron sends this header),
 * or an admin session for manual runs.
 */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET
  const authorization = request.headers.get("authorization") || ""
  const isCron = Boolean(cronSecret) && authorization === `Bearer ${cronSecret}`

  if (!isCron) {
    const admin = await verifyAdminAuth(request)
    if (!admin.isValid) {
      return NextResponse.json({ success: false, error: "Not authorized" }, { status: 403 })
    }
  }

  try {
    const supabase = createServiceClient()
    const cutoff = new Date(Date.now() - MIN_AGE_MS).toISOString()

    const { data: pending, error } = await supabase
      .from("transactions")
      .select(
        "id, user_id, amount, type, status, external_id, provider, provider_transaction_id, fapshi_trans_id, metadata, created_at"
      )
      .eq("status", "pending")
      .in("provider", ["fapshi", "futurapay"])
      .lt("created_at", cutoff)
      .order("created_at", { ascending: true })
      .limit(BATCH_SIZE)

    if (error) {
      console.error("Reconcile sweep query failed:", error)
      return NextResponse.json({ success: false, error: "Query failed" }, { status: 500 })
    }

    const results: Array<Record<string, unknown>> = []

    for (let index = 0; index < (pending?.length || 0); index += CONCURRENCY) {
      const batch = (pending || []).slice(index, index + CONCURRENCY)

      const settled = await Promise.all(
        batch.map(async (transaction) => {
          try {
            return await settleOne(supabase, transaction as PendingTransaction)
          } catch (settleError) {
            console.error("Reconcile settlement failed:", transaction.id, settleError)
            return { id: transaction.id, outcome: "error" }
          }
        })
      )

      results.push(...settled)
    }

    return NextResponse.json({
      success: true,
      scanned: pending?.length || 0,
      results
    })
  } catch (error) {
    console.error("Reconcile cron error:", error)
    return NextResponse.json({ success: false, error: "Reconcile failed" }, { status: 500 })
  }
}
