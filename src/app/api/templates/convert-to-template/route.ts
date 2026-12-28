import { NextRequest, NextResponse } from "next/server"
import {
  isTemplateName,
  proxmoxGuestForName,
} from "@/lib/proxmox/proxmox-template-guests"
import { readProxmoxGuests } from "@/lib/proxmox/proxmox-template-guests-read"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { requireProxmoxSsh } from "@/lib/ssh/root-ssh-auth"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

export const maxDuration = 120

/** Strict validation before passing a VM/template name to host `qm-template`. */
function isSafeConvertTemplateName(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  if (/[\x00-\x1f\x7f]/.test(raw)) return false
  const name = raw.trim()
  if (!isTemplateName(name)) return false
  if (name.includes("..") || /[/\\]/.test(name)) return false
  return true
}

/**
 * Power off a same-named Proxmox VM and convert it to a template.
 * Ludus clones only guests with template: 1, so a finished Packer VM that was
 * never converted still shows as added.
 */
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req)
  if (!admin.ok) return admin.response
  const body = (await req.json().catch(() => null)) as { name?: unknown } | null
  if (!isSafeConvertTemplateName(body?.name)) {
    return finishAdminResponse(
      NextResponse.json({ error: "Template name is not valid" }, { status: 400 }),
      admin,
    )
  }
  const name = body.name.trim()

  let guests
  try {
    guests = await readProxmoxGuests()
  } catch (err) {
    const message = logAndSafeError("templates/convert-to-template", err, "Could not list Proxmox guests")
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 503 }), admin)
  }
  const guest = proxmoxGuestForName(guests, name)
  if (!guest) {
    return finishAdminResponse(
      NextResponse.json({ error: `No Proxmox guest is named ${name}` }, { status: 404 }),
      admin,
    )
  }
  if (!Number.isInteger(guest.vmid) || guest.vmid <= 0) {
    return finishAdminResponse(
      NextResponse.json({ error: "Invalid Proxmox guest VMID" }, { status: 502 }),
      admin,
    )
  }
  if (guest.template) {
    return finishAdminResponse(NextResponse.json({ ok: true, already: true }), admin)
  }

  const ssh = requireProxmoxSsh()
  if (!ssh.ok) {
    return finishAdminResponse(NextResponse.json({ error: ssh.error }, { status: 503 }), admin)
  }
  try {
    await sshExec(
      ssh.creds.sshHost,
      ssh.creds.sshPort,
      ssh.creds.sshUser,
      ssh.creds.sshPass,
      ["qm-template", String(guest.vmid), name],
    )
  } catch (err) {
    const message = logAndSafeError("templates/convert-to-template", err, "Could not convert the VM to a template")
    logLuxRouteAction(req, admin.session, { outcome: "failure", detail: `name=${name} vmid=${guest.vmid}` })
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 502 }), admin)
  }
  logLuxRouteAction(req, admin.session, { detail: `name=${name} vmid=${guest.vmid}` })
  return finishAdminResponse(NextResponse.json({ ok: true, already: false, vmid: guest.vmid }), admin)
}
