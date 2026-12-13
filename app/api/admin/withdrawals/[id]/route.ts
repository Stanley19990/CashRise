import { NextRequest, NextResponse } from "next/server"
import { verifyAdminAuth } from "@/lib/auth-admin"
import { createServiceClient } from "@/lib/server-auth"
import { round2 } from "@/lib/wallet-ledger"

export const runtime = "nodejs"

type Params = { params: { id: string } }

/**
 * Approve or reject one withdrawal request.
 *
 * Money rules:
 *   * only a `pending` withdrawal can be decided, so a double click cannot
 *     deduct twice;
 *   * on approval the user balance is deducted with a compare-and-swap update;
 *   * if the status update fails after the deduction, the deduction is refunded.
 */
export async function PATCH(request: NextRequest, { params }: Params) {
  try {
    const auth = await verifyAdminAuth(request)
    if (!auth.isValid) {
      return NextResponse.json({ success: false, error: auth.error || "Not authorized" }, { status: 403 })
    }

    const withdrawalId = params.id
    if (!withdrawalId) {
      return NextResponse.json({ success: false, error: "Missing withdrawal id" }, { status: 400 })
    }

    const body = await request.json().catch(() => ({}))
    const status = String(body.status || "")

    if (status !== "approved" && status !== "rejected") {
      return NextResponse.json({ success: false, error: "Status must be approved or rejected" }, { status: 400 })
    }

    const supabase = createServiceClient()

    const { data: withdrawal, error: withdrawalError } = await supabase
      .from("withdrawals")
      .select("id, user_id, amount, status")
      .eq("id", withdrawalId)
      .maybeSingle()

    if (withdrawalError) {
      console.error("Withdrawal lookup failed:", withdrawalError)
      return NextResponse.json({ success: false, error: "Could not load the withdrawal" }, { status: 500 })
    }

    if (!withdrawal) {
      return NextResponse.json({ success: false, error: "Withdrawal not found" }, { status: 404 })
    }

    if (withdrawal.status !== "pending") {
      return NextResponse.json(
        { success: false, error: `This withdrawal is already ${withdrawal.status}` },
        { status: 409 }
      )
    }

    const amount = round2(Number(withdrawal.amount || 0))

    if (status === "approved") {
      const { data: userData, error: userError } = await supabase
        .from("users")
        .select("wallet_balance")
        .eq("id", withdrawal.user_id)
        .maybeSingle()

      if (userError || !userData) {
        return NextResponse.json({ success: false, error: "User not found" }, { status: 404 })
      }

      const currentBalance = Number(userData.wallet_balance || 0)

      if (currentBalance < amount) {
        return NextResponse.json(
          { success: false, error: "User balance is lower than the requested withdrawal amount" },
          { status: 400 }
        )
      }

      const { data: deducted, error: deductError } = await supabase
        .from("users")
        .update({ wallet_balance: round2(currentBalance - amount) })
        .eq("id", withdrawal.user_id)
        .eq("wallet_balance", userData.wallet_balance)
        .select("id")
        .maybeSingle()

      if (deductError) {
        console.error("Withdrawal deduction failed:", deductError)
        return NextResponse.json({ success: false, error: "Could not deduct the user balance" }, { status: 500 })
      }

      if (!deducted) {
        return NextResponse.json(
          { success: false, error: "User balance changed during approval. Please retry." },
          { status: 409 }
        )
      }

      const { data: decided, error: decideError } = await supabase
        .from("withdrawals")
        .update({
          status: "approved",
          processed_at: new Date().toISOString()
        })
        .eq("id", withdrawalId)
        .eq("status", "pending")
        .select("id")
        .maybeSingle()

      if (decideError || !decided) {
        console.error("Withdrawal status update failed, refunding:", decideError)

        await supabase
          .from("users")
          .update({ wallet_balance: round2(currentBalance) })
          .eq("id", withdrawal.user_id)

        return NextResponse.json(
          { success: false, error: "This withdrawal was already processed. The balance was not changed." },
          { status: 409 }
        )
      }
    } else {
      const { data: decided, error: decideError } = await supabase
        .from("withdrawals")
        .update({
          status: "rejected",
          processed_at: new Date().toISOString()
        })
        .eq("id", withdrawalId)
        .eq("status", "pending")
        .select("id")
        .maybeSingle()

      if (decideError || !decided) {
        return NextResponse.json(
          { success: false, error: "This withdrawal was already processed" },
          { status: 409 }
        )
      }
    }

    return NextResponse.json({ success: true, status })
  } catch (error) {
    console.error("Withdrawal decision error:", error)
    return NextResponse.json({ success: false, error: "Could not update the withdrawal" }, { status: 500 })
  }
}

export const dynamic = "force-dynamic"
