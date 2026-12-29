import { NextRequest, NextResponse } from "next/server"
import { extractArray } from "@/lib/core/utils"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import type { ProxmoxGuest } from "@/lib/proxmox/proxmox-template-guests"
import { readProxmoxGuests } from "@/lib/proxmox/proxmox-template-guests-read"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { requireSession } from "@/lib/session/require-session"
import { liveSessionIsAdmin, refreshRevokedAdminCookie } from "@/lib/session/session-admin-check"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

export const maxDuration = 60

/** Finished Proxmox templates whose name is one Ludus already lists for this user. */
async function guestsForUser(guests: ProxmoxGuest[], apiKey: string): Promise<ProxmoxGuest[]> {
  const listed = await ludusRequest<unknown>("/templates", { apiKey })
  if (listed.error || !listed.data) return []
  const names = new Set(extractArray<{ name?: string }>(listed.data).map((t) => t?.name))
  return guests
    .filter((g) => g.template && names.has(g.name))
    .map((g) => ({ name: g.name, template: true, vmid: 0, node: "" }))
}

/**
 * Qemu guests on the Ludus host, so a Proxmox template can count as built.
 * An admin sees every guest. Anyone else sees only template names Ludus already
 * shows them, without a VMID or node, so this does not list other users' VMs.
 */
export async function GET(req: NextRequest) {
  const gate = await requireSession(req)
  if (!gate.ok) return gate.response
  const { session } = gate
  const isAdmin = await liveSessionIsAdmin(session)
  const finish = (res: NextResponse) => refreshRevokedAdminCookie(res, session, isAdmin)
  try {
    const guests = await readProxmoxGuests()
    if (isAdmin) return finish(NextResponse.json({ guests }))
    const imp = await resolveAdminImpersonationFromRequest(session, req)
    return finish(NextResponse.json({ guests: await guestsForUser(guests, imp.apiKey || session.apiKey) }))
  } catch (err) {
    const error = logAndSafeError("templates/proxmox-guests", err, "Could not list Proxmox guests")
    return finish(NextResponse.json({ error }, { status: 503 }))
  }
}
