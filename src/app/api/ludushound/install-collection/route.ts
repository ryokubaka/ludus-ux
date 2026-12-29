import { NextRequest, NextResponse } from "next/server"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { buildLudushoundBinary, probeLudushoundHost } from "@/lib/ludushound/ludushound-ssh"
import { installLudushoundCollectionFromTarball } from "@/lib/ludushound/ludushound-ansible-requirements"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { session } = admin

  const imp = await resolveAdminImpersonationFromRequest(session, request)
  const apiKey = imp.apiKey || session.apiKey
  const impersonating = Boolean(imp.apiKey)
  const linuxUser = impersonating
    ? (imp.sshLogin || imp.ludusPrincipal || "").trim() || session.username
    : session.username
  const creds = !impersonating && session.sshPassword?.trim()
    ? { username: session.username, password: session.sshPassword }
    : undefined

  const body = (await request.json().catch(() => ({}))) as { buildBinary?: boolean }
  const probe = await probeLudushoundHost(creds)
  if (probe.error) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "host probe failed" })
    return finishAdminResponse(
      NextResponse.json({ error: `Could not check the Ludus host: ${probe.error}` }, { status: 502 }),
      admin,
    )
  }
  if (!probe.repoPresent) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "repo missing" })
    return finishAdminResponse(
      NextResponse.json(
        {
          error: `LudusHound repo not found at ${probe.ludushoundPath}. Clone bagelByt3s/LudusHound there first.`,
        },
        { status: 400 },
      ),
      admin,
    )
  }

  if (!probe.binaryPresent || body.buildBinary === true) {
    // buildLudushoundBinary installs Go on the Ludus host when missing.
    const built = await buildLudushoundBinary()
    if (!built.ok) {
      logLuxRouteAction(request, session, { outcome: "failure", detail: "build failed" })
      return finishAdminResponse(
        NextResponse.json({ error: built.error || "go build failed" }, { status: 500 }),
        admin,
      )
    }
  }

  const result = await installLudushoundCollectionFromTarball({
    apiKey,
    linuxUser,
  })

  if (!result.ok) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: result.detail })
    return finishAdminResponse(NextResponse.json({ error: result.detail }, { status: 500 }), admin)
  }

  logLuxRouteAction(request, session)
  return finishAdminResponse(NextResponse.json({ ok: true, detail: result.detail }), admin)
}
