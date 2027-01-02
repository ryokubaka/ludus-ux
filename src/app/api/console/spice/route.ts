import { NextRequest, NextResponse } from "next/server"
import { logAndSafeError } from "@/lib/ui/safe-client-error"
import { resolveSession } from "@/lib/session/session"
import { getSettings } from "@/lib/settings/settings-store"
import {
  proxmoxCreateSpiceProxy,
  proxmoxCreateVncProxy,
  proxmoxGetNodeForVmid,
  proxmoxLogin,
  type SpiceProxyInfo,
} from "@/lib/proxmox/proxmox-http"
import { CONSOLE_PAM_PASSWORD_REQUIRED, resolveSessionProxmoxUser } from "@/lib/session/session-proxmox-user"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { isNumericId } from "@/lib/core/validate-id"
import { denyExerciseConsoleIfNeeded } from "@/lib/exercise/guard"
import { exerciseProxmoxAuth, exerciseProxmoxNode } from "@/lib/exercise/proxmox-scope"
import { resolveExerciseProxmoxCredentials, type ExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"

/** Strip CR, LF, NUL, and ASCII control characters to prevent INI line/section injection in `.vv` files. */
function sanitizeVvValue(value: string): string {
  return value.replace(/[\r\n\0\x00-\x1f\x7f]/g, "").trim()
}

function sanitizeVvCa(ca: string): string {
  return ca
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
    .replace(/\n/g, "\\n")
}

function sanitizeVvTitle(vmName: string, fallback: string): string {
  const cleaned = sanitizeVvValue(vmName).slice(0, 128)
  return cleaned || fallback
}

function formatSpiceVv(
  ticket: SpiceProxyInfo & { password: string; host: string },
  vmName: string,
  proxyHost: string,
): string {
  // Keep this as close to what Proxmox itself generates as possible.
  // Extra fields like tls-ciphers, enable-smartcard, enable-usb-autoshare, fullscreen
  // are NOT emitted by Proxmox and can interfere with SPICE agent channel negotiation
  // (breaking clipboard sync and dynamic window scaling).
  const safeHost = sanitizeVvValue(ticket.host)
  const safePassword = sanitizeVvValue(ticket.password)
  const safeProxyHost = sanitizeVvValue(proxyHost)
  const safeTitle = sanitizeVvTitle(vmName, "vm")
  const lines = [
    "[virt-viewer]",
    `password=${safePassword}`,
  ]
  if (ticket["host-subject"]) lines.push(`host-subject=${sanitizeVvValue(String(ticket["host-subject"]))}`)
  lines.push(`secure-attention=${sanitizeVvValue(String(ticket["secure-attention"] || "Ctrl+Alt+Ins"))}`)
  lines.push(`toggle-fullscreen=${sanitizeVvValue(String(ticket["toggle-fullscreen"] || "Shift+F11"))}`)
  if (ticket["tls-port"]) lines.push(`tls-port=${sanitizeVvValue(String(ticket["tls-port"]))}`)
  if (ticket.port) lines.push(`port=${sanitizeVvValue(String(ticket.port))}`)
  lines.push("type=spice")
  lines.push(`release-cursor=${sanitizeVvValue(String(ticket["release-cursor"] || "Ctrl+Alt+R"))}`)
  // proxy= is required — without it virt-viewer tries to resolve "pvespiceproxy" directly
  const proxyUrl = sanitizeVvValue(String(ticket.proxy || `http://${safeProxyHost}:3128`))
  lines.push(`proxy=${proxyUrl}`)
  if (ticket.ca) lines.push(`ca=${sanitizeVvCa(String(ticket.ca))}`)
  lines.push("delete-this-file=1")
  lines.push(`title=${safeTitle}`)
  // resize-guest=1 tells virt-viewer to send resolution-change hints to the guest
  // when the window is resized. Requires spice-vdagent/virtio-win in the guest OS.
  lines.push("resize-guest=1")
  lines.push(`host=${safeHost}`)
  return lines.join("\n") + "\n"
}

function formatVncVv(host: string, port: string, ticket: string, vmName: string): string {
  return [
    "[virt-viewer]",
    "type=vnc",
    `host=${sanitizeVvValue(host)}`,
    `port=${sanitizeVvValue(port)}`,
    `password=${sanitizeVvValue(ticket)}`,
    `title=${sanitizeVvTitle(vmName, "vm")}`,
    "fullscreen=0",
    "delete-this-file=1",
    "toggle-fullscreen=shift+f11",
    "release-cursor=ctrl+alt+r",
  ].join("\n") + "\n"
}

function vvAttachment(body: string, filename: string, consoleType?: "vnc"): Response {
  const safeFilename = sanitizeVvValue(filename).replace(/[^a-zA-Z0-9._-]/g, "_") || "console.vv"
  return new Response(body, {
    headers: {
      "Content-Type": "application/x-virt-viewer",
      "Content-Disposition": `attachment; filename="${safeFilename}"`,
      "Cache-Control": "no-store",
      ...(consoleType ? { "X-Console-Type": consoleType } : {}),
    },
  })
}

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const params = request.nextUrl.searchParams
  const vmId = params.get("vmId")

  if (!vmId || !isNumericId(vmId)) {
    return NextResponse.json({ error: "vmId must be a numeric VM identifier" }, { status: 400 })
  }

  const vmName = sanitizeVvTitle(params.get("vmName") || "", `vm-${vmId}`)

  const spiceConsole = await denyExerciseConsoleIfNeeded(session, request, Number(vmId), "mutate")
  if (spiceConsole.response) return spiceConsole.response
  if (spiceConsole.viewOnly) {
    return NextResponse.json({ error: "White cell consoles are strictly view-only." }, { status: 403 })
  }
  // A SPICE session connects straight to Proxmox, so LUX could not close it on a pause or removal.
  if (spiceConsole.isExerciseVm && spiceConsole.cell) {
    return NextResponse.json({ error: "Exercise participants use the browser console. SPICE is limited to LUX admins." }, { status: 403 })
  }

  try {
    let sshHost: string
    let user: string
    let password: string
    let creds: ExerciseProxmoxCredentials | null = null
    if (spiceConsole.isExerciseVm) {
      creds = resolveExerciseProxmoxCredentials()
      sshHost = creds.host
      user = creds.user
      password = creds.password
    } else {
      password = (session.sshPassword || "").trim()
      if (!password) {
        return NextResponse.json({ error: CONSOLE_PAM_PASSWORD_REQUIRED }, { status: 503 })
      }
      sshHost = getSettings().sshHost
      user = await resolveSessionProxmoxUser(session)
    }

    const auth = creds ? await exerciseProxmoxAuth(creds) : await proxmoxLogin(sshHost, user, password)
    const node = creds ? await exerciseProxmoxNode(creds, auth, vmId) : await proxmoxGetNodeForVmid(sshHost, auth, vmId)
    if (!/^[a-zA-Z0-9._-]+$/.test(node)) throw new Error("Invalid Proxmox node name")

    const safeFileBase = vmName.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "") || `vm-${vmId}`
    const filename = `${safeFileBase.slice(0, 128)}.vv`

    try {
      const ticket = await proxmoxCreateSpiceProxy(sshHost, auth, node, vmId)
      const spicePassword = ticket.password
      const spiceHost = ticket.host
      if (spicePassword && spiceHost) {
        logLuxRouteAction(request, session, { detail: `vmId=${vmId} type=spice` })
        return vvAttachment(
          formatSpiceVv({ ...ticket, password: spicePassword, host: spiceHost }, vmName, sshHost),
          filename,
        )
      }
    } catch {
      // SPICE not available on this VM — fall back to VNC
    }

    const vnc = await proxmoxCreateVncProxy(sshHost, auth, node, vmId, { websocket: false })
    if (!vnc.port || vnc.port === "undefined") throw new Error("VNC ticket missing — is the VM powered on?")

    logLuxRouteAction(request, session, { detail: `vmId=${vmId} type=vnc` })
    return vvAttachment(formatVncVv(sshHost, vnc.port, vnc.ticket, vmName), filename, "vnc")
  } catch (err) {
    const message = (err as Error).message
    logLuxRouteAction(request, session, { outcome: "failure", detail: message.slice(0, 120) })
    return NextResponse.json(
      { error: logAndSafeError("console/spice", err, "Console access failed") },
      { status: 500 },
    )
  }
}
