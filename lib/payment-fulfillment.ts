import type { SupabaseClient } from "@supabase/supabase-js"
import { extractMachineId } from "@/lib/fapshi-payments"
import { createNotificationAndPush } from "@/lib/push-server"

const REFERRAL_BONUS_XAF = 1000

export async function fulfillMachinePurchase(supabase: SupabaseClient, transaction: any) {
  const userId = transaction?.user_id
  const machineId = extractMachineId(transaction)

  if (!userId || !machineId) {
    return { activated: false, bonusPaid: false, error: "Missing user or machine id" }
  }

  const machineTypeId = parseInt(machineId)
  if (!Number.isFinite(machineTypeId)) {
    return { activated: false, bonusPaid: false, error: "Invalid machine id" }
  }

  const { data: existingMachine } = await supabase
    .from("user_machines")
    .select("id")
    .eq("user_id", userId)
    .eq("machine_type_id", machineTypeId)
    .maybeSingle()

  let activated = false

  if (!existingMachine) {
    const { error: insertError } = await supabase.from("user_machines").insert({
      user_id: userId,
      machine_type_id: machineTypeId,
      purchased_at: transaction.created_at || new Date().toISOString(),
      is_active: true,
      activated_at: new Date().toISOString(),
      last_claim_time: new Date().toISOString()
    })

    if (insertError) {
      console.error("Machine activation failed:", insertError)
      return { activated: false, bonusPaid: false, error: insertError.message }
    }

    activated = true

    await recordAdminMachineRevenue(supabase, transaction, machineTypeId)

    await createNotificationAndPush(supabase, {
      user_id: userId,
      title: "Machine activated",
      message: "Your machine purchase is confirmed and mining has started.",
      type: "machine_purchase",
      action_url: "/dashboard",
      related_id: transaction?.id?.toString(),
      metadata: {
        machine_id: machineId,
        transaction_id: transaction?.id
      }
    })
  }

  await syncMachineCount(supabase, userId)
  const bonus = await processReferralBonusForMachine(supabase, userId, machineTypeId.toString())

  return { activated, bonusPaid: bonus.paid, bonusMessage: bonus.message }
}

export async function syncMachineCount(supabase: SupabaseClient, userId: string) {
  const { count } = await supabase
    .from("user_machines")
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId)

  await supabase
    .from("users")
    .update({ machines_owned: count || 0 })
    .eq("id", userId)

  return count || 0
}

async function recordAdminMachineRevenue(supabase: SupabaseClient, transaction: any, machineTypeId: number) {
  const revenueAmount = Math.abs(Number(transaction?.amount || 0))
  if (!Number.isFinite(revenueAmount) || revenueAmount <= 0) return

  const externalId = `admin_machine_revenue_${transaction?.id || transaction?.external_id || `${transaction?.user_id}_${machineTypeId}`}`

  const { data: existingAdminTx } = await supabase
    .from("admin_transactions")
    .select("id")
    .eq("external_id", externalId)
    .maybeSingle()

  if (existingAdminTx) return

  const { data: wallet } = await supabase.from("admin_wallet").select("*").limit(1).maybeSingle()

  if (wallet?.id) {
    await supabase
      .from("admin_wallet")
      .update({
        balance: Number(wallet.balance || 0) + revenueAmount,
        total_received: Number(wallet.total_received || 0) + revenueAmount,
        updated_at: new Date().toISOString()
      })
      .eq("id", wallet.id)
  } else {
    await supabase.from("admin_wallet").insert({
      balance: revenueAmount,
      total_received: revenueAmount,
      total_withdrawn: 0
    })
  }

  await supabase.from("admin_transactions").insert({
    amount: revenueAmount,
    transaction_type: "credit",
    description: `Machine purchase revenue for machine ${machineTypeId}`,
    external_id: externalId,
    status: "completed"
  })
}

async function findOrCreateReferral(supabase: SupabaseClient, userId: string) {
  const { data: existingReferral } = await supabase
    .from("referrals")
    .select("*")
    .eq("referred_id", userId)
    .in("status", ["pending", "active", "completed"])
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle()

  if (existingReferral) return existingReferral

  const { data: referredUser } = await supabase
    .from("users")
    .select("referred_by")
    .eq("id", userId)
    .maybeSingle()

  const referredBy = referredUser?.referred_by?.trim?.()
  if (!referredBy) return null

  let referrer: any = null

  const { data: referrerByCode } = await supabase
    .from("users")
    .select("id")
    .eq("referral_code", referredBy)
    .maybeSingle()

  referrer = referrerByCode

  if (!referrer) {
    const { data: referrerById } = await supabase
      .from("users")
      .select("id")
      .eq("id", referredBy)
      .maybeSingle()

    referrer = referrerById
  }

  if (!referrer?.id || referrer.id === userId) return null

  const { data: createdReferral, error } = await supabase
    .from("referrals")
    .insert({
      referrer_id: referrer.id,
      referred_id: userId,
      referral_date: new Date().toISOString(),
      bonus: 0,
      status: "pending"
    })
    .select("*")
    .single()

  if (error) {
    console.error("Referral repair insert failed:", error)
    return null
  }

  return createdReferral
}

export async function processReferralBonusForMachine(
  supabase: SupabaseClient,
  userId: string,
  machineId: string
) {
  const machineTypeId = Number.parseInt(machineId, 10)
  if (!userId || !Number.isInteger(machineTypeId) || machineTypeId <= 0) {
    return { paid: false, message: "Invalid user or machine" }
  }

  // Referral rewards require a successful machine purchase transaction.
  const { data: successfulPurchase, error: purchaseError } = await supabase
    .from("transactions")
    .select("id")
    .eq("user_id", userId)
    .eq("type", "machine_purchase")
    .eq("status", "successful")
    .eq("metadata->>machine_id", String(machineTypeId))
    .limit(1)
    .maybeSingle()

  if (purchaseError || !successfulPurchase) {
    if (purchaseError) console.error("Confirmed machine purchase lookup failed:", purchaseError)
    return { paid: false, message: purchaseError ? "Could not verify machine purchase" : "No confirmed machine purchase" }
  }

  let referral = await findOrCreateReferral(supabase, userId)

  if (!referral?.id || !referral?.referrer_id) {
    return { paid: false, message: "No referral found" }
  }

  const referrerId = referral.referrer_id
  const bonusExternalId = `ref_bonus_${referral.id}_${userId}_first_machine`

  const { data: existingByExternalId, error: externalIdError } = await supabase
    .from("transactions")
    .select("id")
    .eq("user_id", referrerId)
    .eq("type", "referral_bonus")
    .eq("external_id", bonusExternalId)
    .maybeSingle()

  const { data: existingByMetadata, error: metadataError } = await supabase
    .from("transactions")
    .select("id")
    .eq("user_id", referrerId)
    .eq("type", "referral_bonus")
    .eq("metadata->>referred_user_id", userId)
    .maybeSingle()

  if (externalIdError || metadataError) {
    console.error("Referral transaction lookup failed:", externalIdError || metadataError)
    return { paid: false, message: "Could not verify previous referral payment" }
  }

  if (existingByExternalId || existingByMetadata || (referral.bonus || 0) > 0) {
    return { paid: false, message: "Referral bonus already paid" }
  }

  const { data: lockedReferral, error: lockError } = await supabase
    .from("referrals")
    .update({
      status: "processing",
      reward_notes: `Processing first machine bonus for machine ${machineId}`
    })
    .eq("id", referral.id)
    .in("status", ["pending", "active", "completed"])
    .or("bonus.is.null,bonus.eq.0")
    .select("*")
    .maybeSingle()

  if (lockError || !lockedReferral) {
    return { paid: false, message: "Referral bonus already being processed or already paid" }
  }

  referral = lockedReferral

  const { data: referrer, error: referrerError } = await supabase
    .from("users")
    .select("wallet_balance, total_earned")
    .eq("id", referrerId)
    .single()

  if (referrerError || !referrer) {
    console.error("Referrer fetch failed:", referrerError)
    await supabase.from("referrals").update({ status: "pending" }).eq("id", referral.id)
    return { paid: false, message: "Referrer not found" }
  }

  const { error: walletError } = await supabase
    .from("users")
    .update({
      wallet_balance: (referrer.wallet_balance || 0) + REFERRAL_BONUS_XAF,
      total_earned: (referrer.total_earned || 0) + REFERRAL_BONUS_XAF
    })
    .eq("id", referrerId)

  if (walletError) {
    console.error("Referral wallet credit failed:", walletError)
    await supabase.from("referrals").update({ status: "pending" }).eq("id", referral.id)
    return { paid: false, message: walletError.message }
  }

  await supabase
    .from("referrals")
    .update({
      bonus: REFERRAL_BONUS_XAF,
      status: "active",
      completed_at: new Date().toISOString(),
      reward_applied_at: new Date().toISOString(),
      reward_notes: "Referral first machine bonus paid"
    })
    .eq("id", referral.id)

  const { error: txError } = await supabase.from("transactions").insert({
    user_id: referrerId,
    type: "referral_bonus",
    description: "Referral bonus - referred user purchased a machine",
    amount: REFERRAL_BONUS_XAF,
    currency: "XAF",
    status: "completed",
    external_id: bonusExternalId,
    metadata: {
      referred_user_id: userId,
      machine_id: machineId,
      referral_id: referral.id,
      bonus_amount: REFERRAL_BONUS_XAF
    }
  })

  if (txError) {
    console.error("Referral transaction record failed:", txError)
  }

  await createNotificationAndPush(supabase, {
    user_id: referrerId,
    title: "Referral Bonus Earned",
    message: `You earned ${REFERRAL_BONUS_XAF.toLocaleString()} XAF because your referral purchased their first machine.`,
    type: "referral_bonus",
    action_url: "/referrals",
    related_id: referral.id.toString(),
    metadata: {
      bonus_amount: REFERRAL_BONUS_XAF,
      referred_user_id: userId,
      machine_id: machineId
    }
  })

  return { paid: true, message: "Referral bonus paid" }
}
