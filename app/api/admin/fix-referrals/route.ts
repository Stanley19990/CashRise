import { NextRequest, NextResponse } from "next/server"
import { createServiceClient, requireAuthenticatedUser } from "@/lib/server-auth"
import { extractMachineId } from "@/lib/fapshi-payments"
import { processReferralBonusForMachine } from "@/lib/payment-fulfillment"

const adminEmails = (process.env.ADMIN_EMAILS || "chiastanley3@gmail.com,chiastanleymbeng3@gmail.com")
  .split(",")
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean)

async function getAdminClient(request: NextRequest) {
  const auth = await requireAuthenticatedUser(request)
  if (auth.response) return { response: auth.response, supabase: null }
  if (!auth.user.email || !adminEmails.includes(auth.user.email.toLowerCase())) {
    return { response: NextResponse.json({ success: false, error: "Administrator access required." }, { status: 403 }), supabase: null }
  }
  return { response: null, supabase: createServiceClient() }
}

export async function POST(request: NextRequest) {
  const access = await getAdminClient(request)
  if (access.response) return access.response

  try {
    const supabase = access.supabase!
    const { data: referrals, error } = await supabase
      .from("referrals")
      .select("id, referrer_id, referred_id")
      .in("status", ["pending", "active"])
      .or("bonus.is.null,bonus.eq.0")
      .order("referral_date", { ascending: true })

    if (error) throw error

    let bonusesCredited = 0
    const results = []
    for (const referral of referrals || []) {
      const { data: purchase, error: purchaseError } = await supabase
        .from("transactions")
        .select("metadata, external_id")
        .eq("user_id", referral.referred_id)
        .eq("type", "machine_purchase")
        .eq("status", "successful")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle()

      if (purchaseError) {
        results.push({ referralId: referral.id, status: "error", message: purchaseError.message })
        continue
      }

      const machineId = extractMachineId(purchase)
      if (!machineId) {
        results.push({ referralId: referral.id, status: "pending", message: "No confirmed machine purchase" })
        continue
      }

      const result = await processReferralBonusForMachine(supabase, referral.referred_id, machineId)
      if (result.paid) bonusesCredited += 1000
      results.push({ referralId: referral.id, status: result.paid ? "completed" : "unchanged", message: result.message })
    }

    return NextResponse.json({
      success: true,
      totalChecked: referrals?.length || 0,
      bonusesCredited,
      results
    })
  } catch (error: any) {
    console.error("Referral repair failed:", error)
    return NextResponse.json({ success: false, error: "Referral repair could not be completed." }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  const access = await getAdminClient(request)
  if (access.response) return access.response

  try {
    const { count, error } = await access.supabase!
      .from("referrals")
      .select("id", { count: "exact", head: true })
      .in("status", ["pending", "active"])
      .or("bonus.is.null,bonus.eq.0")
    if (error) throw error
    return NextResponse.json({ success: true, pendingReferralsCount: count || 0 })
  } catch (error: any) {
    return NextResponse.json({ success: false, error: "Could not load referral repair status." }, { status: 500 })
  }
}
