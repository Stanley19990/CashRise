import { NextResponse } from "next/server"
import crypto from "crypto"
import { createServiceClient } from "@/lib/server-auth"
import { convertToXAF } from "@/lib/currency"
import { fulfillMachinePurchase } from "@/lib/payment-fulfillment"

const successfulStatuses = new Set(["completed", "success", "successful"])

export async function POST(request: Request) {
  try {
    const rawBody = await request.text()

    // A signed webhook is proof of origin. Reject any request whose signature
    // does not match instead of trusting the body.
    if (process.env.FUTURAPAY_WEBHOOK_SECRET) {
      const signature =
        request.headers.get("x-futurapay-signature") ||
        request.headers.get("x-signature") ||
        request.headers.get("signature")

      if (!signature) {
        console.warn("Futurapay webhook signature header missing; request rejected.")
        return NextResponse.json({ message: "Missing signature" }, { status: 401 })
      }

      const expected = crypto
        .createHmac("sha256", process.env.FUTURAPAY_WEBHOOK_SECRET)
        .update(rawBody)
        .digest("hex")

      const provided = signature.replace(/^sha256=/i, "").trim()
      const matches =
        provided.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))

      if (!matches) {
        console.warn("Futurapay webhook signature mismatch; request rejected.")
        return NextResponse.json({ message: "Invalid signature" }, { status: 401 })
      }
    }

    let payload: any = {}
    try {
      payload = JSON.parse(rawBody)
    } catch {
      return NextResponse.json({ message: "Invalid JSON body" }, { status: 400 })
    }

    const {
      transaction_id,
      status,
      amount,
      currency,
      customer_transaction_id
    } = payload

    if (!customer_transaction_id) {
      return NextResponse.json({ message: "Missing customer_transaction_id" }, { status: 400 })
    }

    const supabase = createServiceClient()
    const normalizedStatus = String(status || "pending").toLowerCase()

    const { data: transaction, error: txError } = await supabase
      .from("transactions")
      .select("id, user_id, amount, status, type, external_id, metadata, created_at")
      .eq("external_id", customer_transaction_id)
      .eq("provider", "futurapay")
      .maybeSingle()

    if (txError || !transaction) {
      return NextResponse.json({ message: "Transaction not found" }, { status: 404 })
    }

    const isSuccess = successfulStatuses.has(normalizedStatus)
    const metadata = transaction.metadata || {}
    let nextMetadata = {
      ...metadata,
      futurapay_webhook: payload
    }

    if (isSuccess) {
      const amountXAF = Number.isFinite(Number(amount))
        ? convertToXAF(Number(amount), String(currency || transaction.metadata?.local_currency || "XAF").toUpperCase())
        : Number(transaction.amount || 0)

      if (transaction.type === "machine_purchase") {
        const { error: statusError } = await supabase
          .from("transactions")
          .update({
            status: "successful",
            provider_transaction_id: transaction_id || null,
            updated_at: new Date().toISOString(),
            metadata: nextMetadata
          })
          .eq("id", transaction.id)
        if (statusError) throw statusError
        await fulfillMachinePurchase(supabase, { ...transaction, status: "successful", metadata: nextMetadata })
      } else if (!metadata.futurapay_wallet_credited) {
        const { data: userData, error: userError } = await supabase
          .from("users")
          .select("wallet_balance")
          .eq("id", transaction.user_id)
          .single()

        if (userError || !userData) {
          return NextResponse.json({ message: "User not found" }, { status: 404 })
        }

        const newBalance = Number(userData.wallet_balance || 0) + amountXAF

        const { error: balanceError } = await supabase
          .from("users")
          .update({ wallet_balance: newBalance })
          .eq("id", transaction.user_id)

        if (balanceError) {
          return NextResponse.json({ message: balanceError.message }, { status: 500 })
        }

        nextMetadata = {
          ...nextMetadata,
          futurapay_wallet_credited: true,
          futurapay_wallet_credited_at: new Date().toISOString(),
          futurapay_wallet_credit_xaf: amountXAF
        }
      }
    }

    await supabase
      .from("transactions")
      .update({
        status: isSuccess ? (transaction.type === "machine_purchase" ? "successful" : "completed") : normalizedStatus,
        provider_transaction_id: transaction_id || null,
        updated_at: new Date().toISOString(),
        metadata: nextMetadata
      })
      .eq("id", transaction.id)

    return NextResponse.json({ message: "Webhook received" })
  } catch (error: any) {
    console.error("Futurapay webhook error:", error)
    return NextResponse.json({ message: error.message || "Webhook error" }, { status: 500 })
  }
}
