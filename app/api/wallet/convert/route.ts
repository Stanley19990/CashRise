import { NextRequest, NextResponse } from "next/server"
import { createServiceClient, requireAuthenticatedUser } from "@/lib/server-auth"
import { convertCredits, round2 } from "@/lib/wallet-ledger"

export const runtime = "nodejs"

/** 1 CR = 60 XAF (1 CR = $0.10 and $1 = 600 XAF). */
const XAF_PER_CREDIT = 60
const MIN_CONVERSION_CREDITS = 10
const MAX_CONVERSION_CREDITS = 1_000_000

/**
 * Converts credits (CR) into wallet money (XAF).
 *
 * The browser only sends the credit amount. The XAF amount, the rate and the
 * balance checks are all computed here, and the actual balance movement is a
 * single atomic SQL statement (see lib/wallet-ledger.ts), so a double click or
 * a retried request can never overdraw or double-credit an account.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request)
    if (auth.response) return auth.response

    const body = await request.json().catch(() => ({}))
    const edAmount = Number(body.edAmount ?? body.amount)

    if (!Number.isFinite(edAmount) || edAmount <= 0) {
      return NextResponse.json({ success: false, error: "Enter a valid CR amount" }, { status: 400 })
    }

    if (edAmount < MIN_CONVERSION_CREDITS) {
      return NextResponse.json(
        { success: false, error: `Minimum conversion amount is ${MIN_CONVERSION_CREDITS} CR` },
        { status: 400 }
      )
    }

    if (edAmount > MAX_CONVERSION_CREDITS) {
      return NextResponse.json({ success: false, error: "Conversion amount is too large" }, { status: 400 })
    }

    const credits = round2(edAmount)
    const xafAmount = round2(credits * XAF_PER_CREDIT)

    if (xafAmount <= 0) {
      return NextResponse.json({ success: false, error: "Enter a valid CR amount" }, { status: 400 })
    }

    const supabase = createServiceClient()
    const outcome = await convertCredits(supabase, auth.user.id, credits, xafAmount)

    if (!outcome.ok) {
      const message =
        outcome.reason === "insufficient_credits"
          ? "Insufficient CR balance"
          : "Enter a valid CR amount"

      return NextResponse.json({ success: false, error: message }, { status: 400 })
    }

    const now = new Date().toISOString()
    const reference = `conv_${auth.user.id}_${Date.now()}`

    const { error: ledgerError } = await supabase.from("transactions").insert([
      {
        user_id: auth.user.id,
        type: "conversion",
        description: `Converted ${credits} CR to ${xafAmount} XAF`,
        amount: -credits,
        currency: "ED",
        status: "completed",
        external_id: reference,
        provider: "internal",
        metadata: {
          conversion_rate: XAF_PER_CREDIT,
          ed_amount: credits,
          xaf_amount: xafAmount,
          source: "cr_conversion"
        }
      },
      {
        user_id: auth.user.id,
        type: "conversion_credit",
        description: `Received ${xafAmount} XAF from CR conversion`,
        amount: xafAmount,
        currency: "XAF",
        status: "completed",
        external_id: `${reference}_credit`,
        provider: "internal",
        metadata: {
          conversion_rate: XAF_PER_CREDIT,
          ed_amount: credits,
          xaf_amount: xafAmount,
          source: "cr_conversion"
        }
      }
    ])

    if (ledgerError) {
      // The money already moved; surface the failure but keep the balances honest.
      console.error("Conversion ledger write failed:", ledgerError)
    }

    return NextResponse.json({
      success: true,
      edAmount: credits,
      xafAmount,
      edBalance: outcome.edBalance,
      walletBalance: outcome.walletBalance,
      convertedAt: now
    })
  } catch (error) {
    console.error("Conversion error:", error)
    return NextResponse.json(
      { success: false, error: "Conversion could not be completed. Please try again." },
      { status: 500 }
    )
  }
}
