/**
 * Server-side payment verification.
 *
 * The golden rule for this project: a browser or a webhook body is never proof
 * that money moved. Before any wallet credit or machine activation we ask the
 * provider for the authoritative status of the transaction.
 *
 * Every call has a hard timeout so a slow provider can never hang a request or
 * leave a checkout spinner running forever.
 */

const REQUEST_TIMEOUT_MS = 12_000

const FAPSHI_BASE_URL =
  process.env.FAPSHI_BASE_URL || process.env.FAPSHI_ENVIRONMENT || "https://live.fapshi.com"

const FUTURAPAY_STATUS_URL = "https://api.futurapay.com/api/v1/futurapay/payment/status"

export type PaymentStatus = "completed" | "pending" | "failed" | "unknown"

export type VerifiedPayment = {
  provider: "futurapay" | "fapshi"
  status: PaymentStatus
  rawStatus: string
  amount: number | null
  currency: string | null
  providerTransactionId: string | null
  raw: unknown
}

const COMPLETED = new Set(["completed", "complete", "success", "successful", "paid", "approved"])
const FAILED = new Set(["failed", "failure", "declined", "cancelled", "canceled", "expired", "rejected"])
const PENDING = new Set(["pending", "processing", "initiated", "created", "in_progress", "awaiting_payment"])

export function normalizeProviderStatus(raw: unknown): PaymentStatus {
  const value = String(raw ?? "").trim().toLowerCase()
  if (!value) return "unknown"
  if (COMPLETED.has(value)) return "completed"
  if (FAILED.has(value)) return "failed"
  if (PENDING.has(value)) return "pending"
  return "unknown"
}

function pick(...values: unknown[]): unknown {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== "") return value
  }
  return null
}

function toNumber(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function buildResult(
  provider: VerifiedPayment["provider"],
  payload: any,
  fallbackTransactionId: string | null
): VerifiedPayment {
  const body = payload?.data && typeof payload.data === "object" ? payload.data : {}
  const rawStatus = String(pick(body.status, payload?.status, "") ?? "")
  const amount = toNumber(pick(body.amount, payload?.amount, body.total, payload?.total))
  const currency = pick(body.currency, payload?.currency) as string | null

  return {
    provider,
    status: normalizeProviderStatus(rawStatus),
    rawStatus,
    amount,
    currency: currency ? String(currency).toUpperCase() : null,
    providerTransactionId:
      (pick(body.transaction_id, body.transId, payload?.transaction_id, payload?.transId) as string | null) ||
      fallbackTransactionId,
    raw: payload
  }
}

/** Asks Futurapay for the authoritative status of a checkout reference. */
export async function verifyFuturapayPayment(customerTransactionId: string): Promise<VerifiedPayment> {
  const apiKey = process.env.FUTURAPAY_API_KEY
  const siteId = process.env.FUTURAPAY_SITE_ID

  if (!apiKey || !siteId) {
    throw new Error("International checkout is not configured")
  }

  const response = await fetch(FUTURAPAY_STATUS_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      site_id: siteId,
      customer_transaction_id: customerTransactionId
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })

  const payload = await response.json().catch(() => null)

  if (!response.ok) {
    const message = (payload as any)?.message || (payload as any)?.error || `HTTP ${response.status}`
    throw new Error(`Futurapay status check failed: ${message}`)
  }

  return buildResult("futurapay", payload, customerTransactionId)
}

/** Asks Fapshi for the authoritative status of a direct-pay transaction. */
export async function verifyFapshiPayment(transId: string): Promise<VerifiedPayment> {
  const apiUser = process.env.FAPSHI_API_USER
  const apiKey = process.env.FAPSHI_API_KEY

  if (!apiUser || !apiKey) {
    throw new Error("Mobile money payments are not configured")
  }

  const response = await fetch(`${FAPSHI_BASE_URL}/payment-status/${encodeURIComponent(transId)}`, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      apiuser: apiUser,
      apikey: apiKey
    },
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })

  const payload = await response.json().catch(() => null)

  if (!response.ok) {
    const message = (payload as any)?.message || (payload as any)?.error || `HTTP ${response.status}`
    throw new Error(`Fapshi status check failed: ${message}`)
  }

  return buildResult("fapshi", payload, transId)
}
