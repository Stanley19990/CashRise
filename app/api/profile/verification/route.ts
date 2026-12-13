import { NextRequest, NextResponse } from "next/server"
import { createServiceClient, requireAuthenticatedUser } from "@/lib/server-auth"

export const runtime = "nodejs"

type Action = "start" | "step1" | "step1_draft" | "step2" | "step3"

const ACTIONS = new Set<Action>(["start", "step1", "step1_draft", "step2", "step3"])

const text = (value: unknown, max = 300) => {
  if (value === null || value === undefined) return ""
  return String(value).trim().slice(0, max)
}

const isHttpUrl = (value: unknown) => /^https?:\/\//i.test(String(value || ""))

/**
 * Verification progress writes.
 *
 * The browser used to update `verification_status` and `verification_data`
 * directly, which meant anyone could set themselves to "verified" with one
 * request. This route is the only writer now: it accepts a fixed set of
 * actions, merges the section into the existing JSON, and never allows a user
 * to set the final verified state (`id_verification.verified` stays false until
 * an admin approves it).
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request)
    if (auth.response) return auth.response

    const body = await request.json().catch(() => ({}))
    const action = String(body.action || "") as Action

    if (!ACTIONS.has(action)) {
      return NextResponse.json({ success: false, error: "Unknown verification action" }, { status: 400 })
    }

    const supabase = createServiceClient()
    const userId = auth.user.id
    const now = new Date().toISOString()

    const { data: profile, error: profileError } = await supabase
      .from("users")
      .select("verification_data, verification_status")
      .eq("id", userId)
      .maybeSingle()

    if (profileError) {
      console.error("Verification profile lookup failed:", profileError)
      return NextResponse.json({ success: false, error: "Could not load your profile" }, { status: 500 })
    }

    const currentData =
      profile?.verification_data && typeof profile.verification_data === "object"
        ? (profile.verification_data as Record<string, any>)
        : {}

    const update: Record<string, any> = {}

    if (action === "start") {
      update.verification_status = "in_progress"
      update.verification_started_at = now
    }

    if (action === "step1" || action === "step1_draft") {
      const personalInfo = body.personalInfo || body
      const fullName = text(personalInfo.fullName, 120)

      if (!fullName) {
        return NextResponse.json({ success: false, error: "Full name is required" }, { status: 400 })
      }

      const rawMethods = Array.isArray(personalInfo.withdrawalMethods)
        ? personalInfo.withdrawalMethods
        : []

      const withdrawalMethods = rawMethods
        .slice(0, 5)
        .map((method: any) => ({
          name: text(method?.name, 60),
          number: text(method?.number, 40),
          registeredName: text(method?.registeredName, 120)
        }))
        .filter((method: any) => method.name && method.number && method.registeredName)

      const personalInfoData = {
        fullName,
        residence: text(personalInfo.residence, 120),
        job: text(personalInfo.job, 120),
        withdrawalMethods,
        submitted_at: now
      }

      update.full_name = fullName
      update.verification_data = {
        ...currentData,
        personal_info: personalInfoData,
        ...(action === "step1" ? { personal_info_completed: true } : {})
      }

      if (action === "step1") {
        update.verification_status = "in_progress"
        update.verification_started_at = currentData.personal_info?.submitted_at || now
      }
    }

    if (action === "step2") {
      const support = body.supportVerification || body.support_verification || {}

      update.verification_data = {
        ...currentData,
        support_verification: {
          totalReferrals: Number(support.totalReferrals || 0),
          referralsWithMachines: Number(support.referralsWithMachines || 0),
          completedAt: now,
          requirements: {
            minReferrals: 10,
            minReferralsWithMachines: 5,
            minMachineValue: 2500
          }
        },
        support_verified: true
      }
    }

    if (action === "step3") {
      const documents = body.documents || body
      const idVerification = {
        frontIdUrl: text(documents.frontIdUrl, 500),
        backIdUrl: text(documents.backIdUrl, 500),
        selfieUrl: text(documents.selfieUrl, 500),
        uploadedAt: now,
        // Never trusted from the browser; an admin approves this.
        verified: false
      }

      if (!isHttpUrl(idVerification.frontIdUrl) || !isHttpUrl(idVerification.selfieUrl)) {
        return NextResponse.json(
          { success: false, error: "Upload your ID document and selfie before submitting" },
          { status: 400 }
        )
      }

      update.verification_data = {
        ...currentData,
        id_verification: idVerification,
        id_verified: true
      }
      update.verification_status = "in_progress"
      update.verification_completed_at = now
    }

    const { error: updateError } = await supabase.from("users").update(update).eq("id", userId)

    if (updateError) {
      console.error("Verification update failed:", updateError)
      return NextResponse.json({ success: false, error: "Could not save verification progress" }, { status: 500 })
    }

    return NextResponse.json({
      success: true,
      action,
      verificationStatus: update.verification_status || profile?.verification_status || null,
      verificationData: update.verification_data || currentData
    })
  } catch (error) {
    console.error("Verification route error:", error)
    return NextResponse.json(
      { success: false, error: "Verification could not be saved. Please try again." },
      { status: 500 }
    )
  }
}
