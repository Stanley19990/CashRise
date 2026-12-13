import { NextRequest, NextResponse } from "next/server"
import { verifyAdminAuth } from "@/lib/auth-admin"

export const runtime = "nodejs"

/**
 * Server-side admin check.
 *
 * The UI still hides admin links for non-admins, but the real decision lives
 * here so it does not depend on a `NEXT_PUBLIC_*` variable that ships inside
 * the browser bundle.
 */
export async function GET(request: NextRequest) {
  const auth = await verifyAdminAuth(request)

  if (!auth.isValid) {
    return NextResponse.json({ success: false, isAdmin: false, error: auth.error }, { status: 403 })
  }

  return NextResponse.json({
    success: true,
    isAdmin: true,
    email: auth.user?.email || null
  })
}

export const dynamic = "force-dynamic"
