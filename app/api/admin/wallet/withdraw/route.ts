import { NextRequest, NextResponse } from "next/server"
import { verifyAdminAuth } from "@/lib/auth-admin"
import { createServiceClient } from "@/lib/server-auth"
import { round2 } from "@/lib/wallet-ledger"

export const runtime = "nodejs"

/**
 * Platform (admin) withdrawal.
 *
 * Same behaviour as the old `authService.adminWithdraw`, but moved server-side:
 * the browser can no longer write `admin_wallet` directly. The balance update is
 * a compare-and-swap so two concurrent withdrawals cannot spend the same funds.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await verifyAdminAuth(request)
    if (!auth.isValid) {
      return NextResponse.json({ success: false, error: auth.error || "Not authorized" }, { status: 403 })
    }

    const body = await request.json().catch(() => ({}))
    const amount = Number(body.amount)
    const method = String(body.method || "").toUpperCase().slice(0, 40)

    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ success: false, error: "Please enter a valid withdrawal amount" }, { status: 400 })
    }

    if (!method) {
      return NextResponse.json({ success: false, error: "Choose a withdrawal method" }, { status: 400 })
    }

    const withdrawalDetails =
      body.details && typeof body.details === "object" ? body.details : { method: method.toLowerCase() }

    const supabase = createServiceClient()
    const { data: wallet } = await supabase.from("admin_wallet").select("*").limit(1).maybeSingle()

    if (!wallet) {
      return NextResponse.json({ success: false, error: "Admin wallet is not initialised" }, { status: 400 })
    }

    const currentBalance = Number(wallet.balance || 0)

    if (currentBalance < amount) {
      return NextResponse.json({ success: false, error: "Insufficient admin wallet balance" }, { status: 400 })
    }

    const { data: updatedWallet, error: walletError } = await supabase
      .from("admin_wallet")
      .update({
        balance: round2(currentBalance - amount),
        total_withdrawn: round2(Number(wallet.total_withdrawn || 0) + amount),
        updated_at: new Date().toISOString()
      })
      .eq("id", wallet.id)
      .eq("balance", wallet.balance)
      .select("id")
      .maybeSingle()

    if (walletError) {
      console.error("Admin wallet update failed:", walletError)
      return NextResponse.json({ success: false, error: "Could not update the admin wallet" }, { status: 500 })
    }

    if (!updatedWallet) {
      return NextResponse.json(
        { success: false, error: "Wallet balance changed during the request. Please retry." },
        { status: 409 }
      )
    }

    const { error: txError } = await supabase.from("admin_transactions").insert({
      amount: -amount,
      transaction_type: "withdrawal",
      description: `Admin withdrawal via ${method}`,
      status: "completed",
      withdrawal_method: method,
      withdrawal_details: withdrawalDetails
    })

    if (txError) console.error("Admin withdrawal ledger write failed:", txError)

    return NextResponse.json({
      success: true,
      balance: round2(currentBalance - amount),
      totalWithdrawn: round2(Number(wallet.total_withdrawn || 0) + amount)
    })
  } catch (error) {
    console.error("Admin withdrawal error:", error)
    return NextResponse.json({ success: false, error: "An unexpected error occurred" }, { status: 500 })
  }
}

export const dynamic = "force-dynamic"
