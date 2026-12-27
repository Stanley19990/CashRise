import { NextRequest, NextResponse } from "next/server"
import { createServiceClient, requireAuthenticatedUser } from "@/lib/server-auth"
import { extractMachineId } from "@/lib/fapshi-payments"
import { processReferralBonusForMachine } from "@/lib/payment-fulfillment"

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request)
    if (auth.response) return auth.response

    const body = await request.json().catch(() => ({}))
    if (body?.userId && body.userId !== auth.user.id) {
      return NextResponse.json({ success: false, error: "Referral user mismatch." }, { status: 403 })
    }

    const supabase = createServiceClient()
    let machineId = body?.machineId ? String(body.machineId) : ""
    if (!machineId) {
      const { data: purchase, error } = await supabase
        .from("transactions")
        .select("metadata, external_id")
        .eq("user_id", auth.user.id)
        .eq("type", "machine_purchase")
        .eq("status", "successful")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle()
      if (error) throw error
      machineId = extractMachineId(purchase) || ""
    }

    if (!machineId) {
      return NextResponse.json({ success: false, error: "No confirmed machine purchase found." }, { status: 404 })
    }

    const result = await processReferralBonusForMachine(supabase, auth.user.id, machineId)
    return NextResponse.json({
      success: true,
      message: result.message,
      bonusAmount: result.paid ? 1000 : 0
    })
  } catch (error: any) {
    console.error("Referral claim error:", error)
    return NextResponse.json({ success: false, error: "Referral bonus could not be processed." }, { status: 500 })
  }
}
