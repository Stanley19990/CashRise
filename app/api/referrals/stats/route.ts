import { NextRequest, NextResponse } from "next/server"
import { randomBytes } from "crypto"
import { requireAuthenticatedUser, createServiceClient } from "@/lib/server-auth"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request)
    if (auth.response) return auth.response

    const supabase = createServiceClient()

    const { data: profile, error: profileError } = await supabase
      .from("users")
      .select("referral_code, username")
      .eq("id", auth.user.id)
      .maybeSingle()

    if (profileError) {
      return NextResponse.json({ success: false, error: profileError.message }, { status: 500 })
    }

    let referralCode = profile?.referral_code || ""
    if (!referralCode && profile) {
      const prefix = (profile.username || "user").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8) || "user"
      for (let attempt = 0; attempt < 5 && !referralCode; attempt++) {
        const candidate = `${prefix}${randomBytes(5).toString("hex").toUpperCase()}`
        const { data: updated, error: updateError } = await supabase
          .from("users")
          .update({ referral_code: candidate })
          .eq("id", auth.user.id)
          .is("referral_code", null)
          .select("referral_code")
          .maybeSingle()
        if (!updateError && updated?.referral_code) referralCode = updated.referral_code
        if (updateError && attempt === 4) throw updateError
        if (!referralCode) {
          const { data: current } = await supabase.from("users").select("referral_code").eq("id", auth.user.id).maybeSingle()
          referralCode = current?.referral_code || ""
        }
      }
    }

    const { data: referrals, error: referralsError } = await supabase
      .from("referrals")
      .select(`
        id,
        referred_id,
        bonus,
        referral_date,
        completed_at,
        referred_user:users!referrals_referred_id_fkey(
          username,
          email,
          created_at
        )
      `)
      .eq("referrer_id", auth.user.id)
      .order("referral_date", { ascending: false })

    if (referralsError) {
      return NextResponse.json({ success: false, error: referralsError.message }, { status: 500 })
    }

    const referredIds = (referrals || []).map((referral: any) => referral.referred_id).filter(Boolean)
    const purchasedMap: Record<string, boolean> = {}
    const purchasedAtMap: Record<string, string> = {}

    if (referredIds.length > 0) {
      const { data: purchases, error: machinesError } = await supabase
        .from("transactions")
        .select("user_id, created_at, metadata")
        .in("user_id", referredIds)
        .eq("type", "machine_purchase")
        .eq("status", "successful")
        .order("created_at", { ascending: true })

      if (machinesError) {
        return NextResponse.json({ success: false, error: machinesError.message }, { status: 500 })
      }

      ;(purchases || []).forEach((purchase: any) => {
        if (!purchase.user_id) return
        purchasedMap[purchase.user_id] = true
        if (!purchasedAtMap[purchase.user_id] && purchase.created_at) {
          purchasedAtMap[purchase.user_id] = purchase.created_at
        }
      })
    }

    const { data: bonusTransactions, error: bonusesError } = await supabase
      .from("transactions")
      .select("amount, metadata")
      .eq("user_id", auth.user.id)
      .eq("type", "referral_bonus")
      .eq("status", "completed")
    if (bonusesError) return NextResponse.json({ success: false, error: bonusesError.message }, { status: 500 })

    const bonusByReferral = new Map<string, number>()
    const bonusByReferredUser = new Map<string, number>()
    for (const transaction of bonusTransactions || []) {
      const amount = Number(transaction.amount) || 0
      const referralId = transaction.metadata?.referral_id
      const referredId = transaction.metadata?.referred_user_id
      if (referralId) bonusByReferral.set(String(referralId), Math.max(amount, bonusByReferral.get(String(referralId)) || 0))
      if (referredId) bonusByReferredUser.set(String(referredId), Math.max(amount, bonusByReferredUser.get(String(referredId)) || 0))
    }

    const enrichedReferrals = (referrals || []).map((referral: any) => ({
      ...referral,
      bonus: Math.max(Number(referral.bonus) || 0, bonusByReferral.get(String(referral.id)) || 0, bonusByReferredUser.get(String(referral.referred_id)) || 0),
      hasPurchased: Boolean(purchasedMap[referral.referred_id]),
      purchasedAt: purchasedAtMap[referral.referred_id] || referral.completed_at || null
    }))

    return NextResponse.json({
      success: true,
      referralCode,
      username: profile?.username || "",
      referrals: enrichedReferrals
    })
  } catch (error: any) {
    console.error("Referral stats error:", error)
    return NextResponse.json({ success: false, error: error.message || "Internal server error" }, { status: 500 })
  }
}
