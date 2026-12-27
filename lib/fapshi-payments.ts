import type { SupabaseClient } from "@supabase/supabase-js"

export const getFapshiBaseUrl = () => {
  const configured = process.env.FAPSHI_BASE_URL || process.env.FAPSHI_ENVIRONMENT || "live"
  const normalized = configured.trim().toLowerCase()

  if (normalized === "sandbox" || normalized === "test") return "https://sandbox.fapshi.com"
  if (normalized === "live" || normalized === "production") return "https://live.fapshi.com"
  return configured.replace(/\/+$/, "")
}

export async function getFapshiPaymentStatus(transId: string) {
  const apiUser = process.env.FAPSHI_API_USER
  const apiKey = process.env.FAPSHI_API_KEY
  if (!apiUser || !apiKey) throw new Error("Payment service is not configured. Please try again later.")

  const response = await fetch(`${getFapshiBaseUrl()}/payment-status/${encodeURIComponent(transId)}`, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      apiuser: apiUser,
      apikey: apiKey
    },
    signal: AbortSignal.timeout(12000),
    cache: "no-store"
  })
  const payload = await response.json().catch(() => null)

  if (!response.ok) {
    const message = payload?.message || payload?.error || "Unable to verify payment status"
    const error = new Error(message) as Error & { statusCode?: number }
    error.statusCode = response.status
    throw error
  }

  return payload
}

export const normalizeFapshiStatus = (status: string | null | undefined) => {
  if (!status) return "unknown"

  const normalized = status.toLowerCase()

  if (["successful", "success", "completed", "complete"].includes(normalized)) {
    return "successful"
  }

  if (["failed", "fail"].includes(normalized)) {
    return "failed"
  }

  if (["canceled", "cancelled"].includes(normalized)) {
    return "cancelled"
  }

  if (normalized === "expired") {
    return "expired"
  }

  if (["created", "pending", "processing", "in_progress"].includes(normalized)) {
    return "pending"
  }

  return normalized
}

export const FAPSHI_FAILED_GRACE_MS = 5 * 60 * 1000
export const FAPSHI_CANCELLED_OR_EXPIRED_GRACE_MS = 30 * 60 * 1000

export const isFapshiDeferredFailureStatus = (status: string | null | undefined) => {
  return status === "failed" || status === "cancelled" || status === "expired"
}

const getFapshiStatusGraceMs = (status: string | null | undefined) => {
  if (status === "failed") return FAPSHI_FAILED_GRACE_MS
  if (status === "cancelled" || status === "expired") return FAPSHI_CANCELLED_OR_EXPIRED_GRACE_MS
  return 0
}

export const getFapshiPendingGraceUntil = (status: string | null | undefined, createdAt?: string | null) => {
  if (!isFapshiDeferredFailureStatus(status) || !createdAt) return null

  const createdAtMs = new Date(createdAt).getTime()
  if (!Number.isFinite(createdAtMs)) return null

  return new Date(createdAtMs + getFapshiStatusGraceMs(status)).toISOString()
}

export const shouldKeepFapshiPaymentPending = (
  status: string | null | undefined,
  createdAt?: string | null,
  now = Date.now()
) => {
  if (!isFapshiDeferredFailureStatus(status) || !createdAt) return false

  const createdAtMs = new Date(createdAt).getTime()
  if (!Number.isFinite(createdAtMs)) return false

  return now - createdAtMs < getFapshiStatusGraceMs(status)
}

export const extractFapshiStatus = (payload: any) => {
  return payload?.status || payload?.data?.status || (Array.isArray(payload) ? payload?.[0]?.status : null)
}

export const extractMachineId = (source: any) => {
  return (
    source?.metadata?.machineId ||
    source?.metadata?.machine_id ||
    source?.metadata?.machine_type_id ||
    source?.metadata?.metadata?.machineId ||
    source?.metadata?.metadata?.machine_id ||
    source?.metadata?.metadata?.machine_type_id ||
    (typeof source?.external_id === "string" ? source.external_id.split("_")[1] : null) ||
    (typeof source?.externalId === "string" ? source.externalId.split("_")[1] : null)
  )
}

export async function ensureFapshiTransaction(
  supabase: SupabaseClient,
  payload: any,
  expectedUserId?: string
) {
  const transId = payload?.transId || payload?.data?.transId
  const externalId = payload?.externalId || payload?.data?.externalId
  const userId = payload?.userId || payload?.data?.userId

  if (!transId) return null

  const { data: existing } = await supabase
    .from("transactions")
    .select("id, user_id, amount, type, external_id, metadata, status, created_at")
    .eq("fapshi_trans_id", transId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle()

  if (existing) return existing

  const machineId = extractMachineId({ external_id: externalId })
  if (!userId || !externalId || !machineId || (expectedUserId && userId !== expectedUserId)) return null
  if (!externalId.startsWith(`MACHINE_${machineId}_${userId}_`)) return null

  const { data: existingByExternalId } = await supabase
    .from("transactions")
    .select("id, user_id, amount, type, external_id, fapshi_trans_id, metadata, status, created_at")
    .eq("external_id", externalId)
    .eq("user_id", userId)
    .eq("type", "machine_purchase")
    .maybeSingle()

  if (existingByExternalId) {
    const { error: linkError } = await supabase
      .from("transactions")
      .update({
        fapshi_trans_id: transId,
        status: normalizeFapshiStatus(extractFapshiStatus(payload)),
        updated_at: new Date().toISOString()
      })
      .eq("id", existingByExternalId.id)
    if (linkError) {
      console.error("Failed to link recovered Fapshi transaction:", linkError)
      return null
    }
    return { ...existingByExternalId, fapshi_trans_id: transId }
  }

  const { data: machine } = await supabase
    .from("machine_types")
    .select("name, price")
    .eq("id", parseInt(machineId))
    .maybeSingle()

  const rawAmount = Number(payload?.amount || payload?.data?.amount || machine?.price || 0)
  const amount = Number.isFinite(rawAmount) ? rawAmount : 0

  const { data: created, error } = await supabase
    .from("transactions")
    .insert({
      user_id: userId,
      type: "machine_purchase",
      description: `Purchase ${machine?.name || `Machine ${machineId}`}`,
      amount: -Math.abs(amount),
      currency: "XAF",
      status: normalizeFapshiStatus(extractFapshiStatus(payload)),
      external_id: externalId,
      fapshi_trans_id: transId,
      metadata: {
        machine_id: machineId,
        machine_name: machine?.name || null,
        recovered_from_fapshi: true
      }
    })
    .select("id, user_id, amount, type, external_id, metadata, status, created_at")
    .single()

  if (error) {
    console.error("Failed to recover Fapshi transaction:", error)
    return null
  }

  return created
}
