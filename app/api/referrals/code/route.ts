import { NextRequest, NextResponse } from "next/server"
import { createServiceClient, requireAuthenticatedUser } from "@/lib/server-auth"

export const runtime = "nodejs"

const randomSuffix = () => {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  let out = ""
  for (let i = 0; i < 4; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  return out
}

const buildCode = (username: string | null) => {
  const base =
    (username || "user")
      .replace(/[^a-zA-Z0-9]/g, "")
      .toLowerCase()
      .substring(0, 8) || "user"
  return `${base}${randomSuffix()}`
}

/**
 * Returns the caller's referral code, creating a unique one on first use.
 *
 * The browser used to write `referral_code` directly on the users table, which
 * is also the column that earns referral bonuses - so it must not be writable
 * from the client.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request)
    if (auth.response) return auth.response

    const supabase = createServiceClient()

    const { data: profile, error: profileError } = await supabase
      .from("users")
      .select("id, username, referral_code")
      .eq("id", auth.user.id)
      .maybeSingle()

    if (profileError) {
      console.error("Referral code lookup failed:", profileError)
      return NextResponse.json({ success: false, error: "Could not load your referral code" }, { status: 500 })
    }

    if (profile?.referral_code) {
      return NextResponse.json({ success: true, referralCode: profile.referral_code, created: false })
    }

    for (let attempt = 0; attempt < 6; attempt++) {
      const candidate = buildCode(profile?.username || null)

      const { data: existing } = await supabase
        .from("users")
        .select("id")
        .eq("referral_code", candidate)
        .maybeSingle()

      if (existing) continue

      const { error: updateError } = await supabase
        .from("users")
        .update({ referral_code: candidate })
        .eq("id", auth.user.id)
        .is("referral_code", null)

      if (updateError) {
        // Unique violation on a concurrent request: re-read and return it.
        const { data: fresh } = await supabase
          .from("users")
          .select("referral_code")
          .eq("id", auth.user.id)
          .maybeSingle()

        if (fresh?.referral_code) {
          return NextResponse.json({ success: true, referralCode: fresh.referral_code, created: false })
        }

        console.error("Referral code update failed:", updateError)
        return NextResponse.json({ success: false, error: "Could not create your referral code" }, { status: 500 })
      }

      const { data: saved } = await supabase
        .from("users")
        .select("referral_code")
        .eq("id", auth.user.id)
        .maybeSingle()

      return NextResponse.json({
        success: true,
        referralCode: saved?.referral_code || candidate,
        created: true
      })
    }

    return NextResponse.json({ success: false, error: "Could not create a unique referral code" }, { status: 500 })
  } catch (error) {
    console.error("Referral code error:", error)
    return NextResponse.json({ success: false, error: "Could not create your referral code" }, { status: 500 })
  }
}
