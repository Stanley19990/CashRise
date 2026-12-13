import { NextRequest, NextResponse } from "next/server"
import { createServiceClient, requireAuthenticatedUser } from "@/lib/server-auth"
import { creditWalletOnce } from "@/lib/wallet-ledger"

export const runtime = "nodejs"

const SOCIAL_BONUS_XAF = 500

/**
 * One-off completion bonus for following the CashRise social channels.
 *
 * Previously the browser set `wallet_balance` itself, so any logged-in user
 * could award themselves the bonus repeatedly. Now the server checks the flag,
 * credits through the idempotent ledger (keyed per user) and records the
 * transaction. The unique ledger key means even a double click pays once.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request)
    if (auth.response) return auth.response

    const supabase = createServiceClient()
    const userId = auth.user.id

    const { data: profile, error: profileError } = await supabase
      .from("users")
      .select("wallet_balance, social_media_completed, social_media_bonus_paid")
      .eq("id", userId)
      .maybeSingle()

    if (profileError) {
      console.error("Social bonus profile lookup failed:", profileError)
      return NextResponse.json({ success: false, error: "Could not load your profile" }, { status: 500 })
    }

    if (!profile) {
      return NextResponse.json({ success: false, error: "Profile not found" }, { status: 404 })
    }

    const alreadyPaid = Boolean(profile.social_media_completed || profile.social_media_bonus_paid)

    if (alreadyPaid) {
      return NextResponse.json({
        success: true,
        alreadyCompleted: true,
        bonusAmount: 0,
        walletBalance: Number(profile.wallet_balance || 0),
        message: "You already completed this task"
      })
    }

    const outcome = await creditWalletOnce(supabase, {
      userId,
      amount: SOCIAL_BONUS_XAF,
      provider: "internal",
      eventId: `social_bonus:${userId}`,
      currency: "XAF",
      metadata: { bonus_type: "social_media_completion" }
    })

    await supabase
      .from("users")
      .update({
        social_media_completed: true,
        social_media_bonus_paid: true
      })
      .eq("id", userId)

    if (outcome.credited) {
      const { error: txError } = await supabase.from("transactions").insert({
        user_id: userId,
        type: "social_bonus",
        description: "Social media completion bonus",
        amount: SOCIAL_BONUS_XAF,
        currency: "XAF",
        status: "completed",
        external_id: `social_bonus_${userId}`,
        provider: "internal",
        metadata: { bonus_type: "social_media_completion" }
      })

      if (txError) console.error("Social bonus transaction record failed:", txError)
    }

    return NextResponse.json({
      success: true,
      alreadyCompleted: !outcome.credited,
      bonusAmount: outcome.credited ? SOCIAL_BONUS_XAF : 0,
      walletBalance: outcome.newBalance,
      message: outcome.credited
        ? `You earned ${SOCIAL_BONUS_XAF} XAF`
        : "You already completed this task"
    })
  } catch (error) {
    console.error("Social bonus error:", error)
    return NextResponse.json(
      { success: false, error: "Bonus could not be applied. Please try again." },
      { status: 500 }
    )
  }
}
