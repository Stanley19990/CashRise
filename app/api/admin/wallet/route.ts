import { NextRequest, NextResponse } from "next/server"
import { verifyAdminAuth } from "@/lib/auth-admin"
import { createServiceClient } from "@/lib/server-auth"

export const runtime = "nodejs"

/**
 * Platform wallet + recent platform ledger.
 *
 * `admin_wallet` / `admin_transactions` are no longer readable with the public
 * anon key (see scripts/06-security-hardening.sql), so the admin dashboard gets
 * them through this service-role route instead.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await verifyAdminAuth(request)
    if (!auth.isValid) {
      return NextResponse.json({ success: false, error: auth.error || "Not authorized" }, { status: 403 })
    }

    const supabase = createServiceClient()

    const [{ data: wallet }, { data: transactions, error: txError }] = await Promise.all([
      supabase.from("admin_wallet").select("*").limit(1).maybeSingle(),
      supabase
        .from("admin_transactions")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(50)
    ])

    if (txError) console.error("Admin transactions load failed:", txError)

    return NextResponse.json({
      success: true,
      wallet: {
        balance: Number(wallet?.balance || 0),
        totalReceived: Number(wallet?.total_received || 0),
        totalWithdrawn: Number(wallet?.total_withdrawn || 0)
      },
      transactions: transactions || []
    })
  } catch (error) {
    console.error("Admin wallet load error:", error)
    return NextResponse.json({ success: false, error: "Could not load the admin wallet" }, { status: 500 })
  }
}

export const dynamic = "force-dynamic"
