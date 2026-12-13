import { NextRequest, NextResponse } from "next/server"
import { createServiceClient, requireAuthenticatedUser } from "@/lib/server-auth"

export const runtime = "nodejs"

/**
 * Starts (or resumes) a mining machine.
 *
 * The browser used to write `user_machines` directly, which also allowed it to
 * rewrite `last_claim_time` and `total_earned`. This route only flips the
 * machine on: it never moves an existing claim window, so it cannot be used to
 * farm extra claims.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request)
    if (auth.response) return auth.response

    const { userMachineId } = await request.json().catch(() => ({}))
    if (!userMachineId) {
      return NextResponse.json({ success: false, error: "Missing userMachineId" }, { status: 400 })
    }

    const supabase = createServiceClient()

    const { data: machine, error: machineError } = await supabase
      .from("user_machines")
      .select("id, user_id, is_active, activated_at, last_claim_time")
      .eq("id", userMachineId)
      .eq("user_id", auth.user.id)
      .maybeSingle()

    if (machineError) {
      console.error("Machine start lookup failed:", machineError)
      return NextResponse.json({ success: false, error: "Could not load your machine" }, { status: 500 })
    }

    if (!machine) {
      return NextResponse.json({ success: false, error: "Machine not found" }, { status: 404 })
    }

    const now = new Date().toISOString()

    const { error: updateError } = await supabase
      .from("user_machines")
      .update({
        is_active: true,
        activated_at: machine.activated_at || now,
        // Only set the claim window the first time; never reset it.
        last_claim_time: machine.last_claim_time || now
      })
      .eq("id", machine.id)
      .eq("user_id", auth.user.id)

    if (updateError) {
      console.error("Machine start update failed:", updateError)
      return NextResponse.json({ success: false, error: "Could not start mining" }, { status: 500 })
    }

    return NextResponse.json({ success: true, activatedAt: machine.activated_at || now })
  } catch (error) {
    console.error("Machine start error:", error)
    return NextResponse.json({ success: false, error: "Could not start mining" }, { status: 500 })
  }
}
