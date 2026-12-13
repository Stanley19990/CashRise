import { NextRequest, NextResponse } from "next/server"
import { createServiceClient, requireAuthenticatedUser } from "@/lib/server-auth"

export const runtime = "nodejs"

const PROFILE_FIELDS = ["full_name", "phone", "avatar_url"] as const

/**
 * Whitelisted self-service profile updates.
 *
 * This replaces `supabase.from("users").update(...)` in the browser. Only the
 * fields a profile screen actually edits are accepted; balances, verification
 * status, earnings and referral bonuses can never be set from here.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request)
    if (auth.response) return auth.response

    const body = await request.json().catch(() => ({}))
    const patch: Record<string, any> = {}

    for (const field of PROFILE_FIELDS) {
      if (typeof body[field] === "string") {
        const value = String(body[field]).trim()
        if (value.length > 200) {
          return NextResponse.json({ success: false, error: `${field} is too long` }, { status: 400 })
        }
        patch[field] = value || null
      }
    }

    // `country` is jsonb in the database. Keep the same shape the app already
    // stores: { id, code, name, currency, dialCode, ... }.
    if (body.country && typeof body.country === "object" && typeof body.country.code === "string") {
      const code = body.country.code.trim().toUpperCase().slice(0, 2)
      patch.country = { ...body.country, code }
      patch.lastCurrencyUpdate = new Date().toISOString()
    }

    if (typeof body.lastCurrencyUpdate === "string" || body.country) {
      patch.lastCurrencyUpdate = new Date().toISOString()
    }

    if (typeof body.preferredLanguage === "string") {
      const language = body.preferredLanguage.trim().slice(0, 10)
      if (language) patch.preferredLanguage = language
    }

    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ success: false, error: "Nothing to update" }, { status: 400 })
    }

    const supabase = createServiceClient()
    const { error } = await supabase.from("users").update(patch).eq("id", auth.user.id)

    if (error) {
      console.error("Profile update failed:", error)
      return NextResponse.json({ success: false, error: "Could not save your profile" }, { status: 500 })
    }

    return NextResponse.json({ success: true, updated: Object.keys(patch) })
  } catch (error) {
    console.error("Profile update error:", error)
    return NextResponse.json({ success: false, error: "Could not save your profile" }, { status: 500 })
  }
}
