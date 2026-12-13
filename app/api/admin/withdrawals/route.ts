import { NextRequest, NextResponse } from "next/server"
import { verifyAdminAuth } from "@/lib/auth-admin"
import { createServiceClient } from "@/lib/server-auth"

export const runtime = "nodejs"

/** Lists withdrawal requests for the admin dashboard (service role only). */
export async function GET(request: NextRequest) {
  try {
    const auth = await verifyAdminAuth(request)
    if (!auth.isValid) {
      return NextResponse.json({ success: false, error: auth.error || "Not authorized" }, { status: 403 })
    }

    const supabase = createServiceClient()
    const { data, error } = await supabase
      .from("withdrawals")
      .select(
        `
        *,
        users (
          username,
          email
        )
      `
      )
      .order("created_at", { ascending: false })

    if (error) {
      console.error("Admin withdrawals load failed:", error)
      return NextResponse.json({ success: false, error: "Could not load withdrawals" }, { status: 500 })
    }

    return NextResponse.json({ success: true, withdrawals: data || [] })
  } catch (error) {
    console.error("Admin withdrawals error:", error)
    return NextResponse.json({ success: false, error: "Could not load withdrawals" }, { status: 500 })
  }
}

export const dynamic = "force-dynamic"
