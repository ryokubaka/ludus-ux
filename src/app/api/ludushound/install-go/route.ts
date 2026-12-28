import { NextRequest, NextResponse } from "next/server"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { installGoToolchain, isLudushoundSshConfigured } from "@/lib/ludushound/ludushound-ssh"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

/** Install official Go toolchain on Ludus host under /usr/local/go (admin-only root SSH). */
export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response

  if (!isLudushoundSshConfigured()) {
    return finishAdminResponse(
      NextResponse.json({ error: "SSH not configured. Set LUDUS_SSH_HOST." }, { status: 400 }),
      admin,
    )
  }

  const result = await installGoToolchain()
  if (!result.ok) {
    logLuxRouteAction(request, admin.session, { outcome: "failure", detail: result.detail })
    return finishAdminResponse(NextResponse.json({ error: result.detail }, { status: 500 }), admin)
  }

  logLuxRouteAction(request, admin.session)
  return finishAdminResponse(NextResponse.json({ ok: true, detail: result.detail }), admin)
}
