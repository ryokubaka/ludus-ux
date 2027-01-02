import { NextRequest, NextResponse } from "next/server"
import { requireSession } from "@/lib/session/require-session"
import { getSettings } from "@/lib/settings/settings-store"
import { proxmoxLogin, proxmoxGetNodeForVmid, proxmoxCreateVncProxy } from "@/lib/proxmox/proxmox-http"
import { CONSOLE_PAM_PASSWORD_REQUIRED, resolveSessionProxmoxUser } from "@/lib/session/session-proxmox-user"
import { storeVncSession } from "@/lib/proxmox/vnc-token-store"
import { logAndSafeError } from "@/lib/ui/safe-client-error"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { isNumericId } from "@/lib/core/validate-id"
import { participantSessionId } from "@/lib/exercise/platform/access-policy"
import { denyExerciseConsoleIfNeeded } from "@/lib/exercise/guard"
import { exerciseProxmoxAuth, exerciseProxmoxNode } from "@/lib/exercise/proxmox-scope"
import { resolveExerciseProxmoxCredentials, type ExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const { session } = gate

  const vmId = request.nextUrl.searchParams.get("vmId")
  const vmName = request.nextUrl.searchParams.get("vmName") || `vm-${vmId}`
  if (!vmId || !isNumericId(vmId)) {
    return NextResponse.json({ error: "vmId must be a numeric VM identifier" }, { status: 400 })
  }

  const exerciseConsole = await denyExerciseConsoleIfNeeded(session, request, Number(vmId), "console")
  if (exerciseConsole.response) return exerciseConsole.response

  try {
    let pveHost: string
    let pveUser: string
    let pvePassword: string
    let creds: ExerciseProxmoxCredentials | null = null

    if (exerciseConsole.isExerciseVm) {
      // Broker exercise VMs using LUX's service Proxmox credential so cell users
      // never need direct Proxmox or Ludus permissions on exercise ranges.
      creds = resolveExerciseProxmoxCredentials()
      pveHost = creds.host
      pveUser = creds.user
      pvePassword = creds.password
    } else {
      const settings = getSettings()
      const password = (session.sshPassword || "").trim()
      if (!password) {
        return NextResponse.json({ error: CONSOLE_PAM_PASSWORD_REQUIRED }, { status: 503 })
      }
      pveHost = settings.sshHost
      pveUser = await resolveSessionProxmoxUser(session)
      pvePassword = password
    }

    const auth = creds ? await exerciseProxmoxAuth(creds) : await proxmoxLogin(pveHost, pveUser, pvePassword)
    const node = creds ? await exerciseProxmoxNode(creds, auth, vmId) : await proxmoxGetNodeForVmid(pveHost, auth, vmId)
    const vnc = await proxmoxCreateVncProxy(pveHost, auth, node, vmId)

    // Store connection data under a short-lived one-time token.
    // `viewOnly` is enforced server-side in server/ws-server.ts via RfbViewOnlyFilter.
    const token = storeVncSession({
      username: session.username,
      pveHost,
      wsPath: vnc.wsPath,
      port: vnc.port,
      vncticket: vnc.ticket,
      pveAuthCookie: auth.cookie,
      pveApiToken: auth.apiToken,
      pveUser,
      pvePassword,
      node,
      vmid: vmId,
      viewOnly: exerciseConsole.viewOnly,
      exerciseId: exerciseConsole.vm?.exerciseId,
      exerciseCell: exerciseConsole.cell ?? undefined,
      exerciseUser: exerciseConsole.username,
      participantSession: participantSessionId(session),
    })

    logLuxRouteAction(request, session, {
      detail: `vmId=${vmId} vmName=${vmName}${exerciseConsole.isExerciseVm ? ` exercise=1 viewOnly=${exerciseConsole.viewOnly}` : ""}`,
    })
    return NextResponse.json({ token, ticket: vnc.ticket, vmName, viewOnly: exerciseConsole.viewOnly })
  } catch (err) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "Console connection failed" })
    return NextResponse.json({ error: logAndSafeError("vnc-info", err, "Console connection failed") }, { status: 500 })
  }
}
