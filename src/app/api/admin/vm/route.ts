/**
 * /api/admin/vm
 *
 * Admin-only endpoint for direct Proxmox VM management operations that are
 * not available through the Ludus API (e.g. deleting a single VM without
 * removing the entire range).
 *
 * PUT    ?proxmoxId=<id>&action=start|stop[&node=<node>]  — power control via pvesh
 * DELETE ?proxmoxId=<id>[&node=<node>]                    — stop then destroy via pvesh
 */

import { NextRequest, NextResponse } from "next/server"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { requireProxmoxSsh } from "@/lib/ssh/root-ssh-auth"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

/** Validate an optional requested Proxmox node against the live `/nodes` list. */
async function resolveProxmoxNode(
  sshHost: string,
  sshPort: number,
  sshUser: string,
  sshPass: string,
  requestedNode: string | null,
): Promise<{ ok: true; node: string } | { ok: false; status: number; error: string }> {
  const nodeJson = await sshExec(
    sshHost,
    sshPort,
    sshUser,
    sshPass,
    ["pvesh", "get", "/nodes", "--output-format", "json"],
  )
  const nodes = JSON.parse(nodeJson) as Array<{ node: string }>
  if (!nodes?.length) throw new Error("No Proxmox nodes found")

  const wanted = requestedNode?.trim()
  if (!wanted) return { ok: true, node: nodes[0].node }

  const match = nodes.find((n) => n.node === wanted)
  if (!match) {
    return { ok: false, status: 400, error: `Unknown Proxmox node "${wanted}"` }
  }
  return { ok: true, node: match.node }
}

/** PUT ?proxmoxId=<id>&action=start|stop[&node=<node>]  — power control via pvesh */
export async function PUT(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { session } = admin

  const proxmoxId = request.nextUrl.searchParams.get("proxmoxId")
  const action = request.nextUrl.searchParams.get("action")
  const requestedNode = request.nextUrl.searchParams.get("node")
  if (!proxmoxId || !/^\d+$/.test(proxmoxId) || isNaN(Number(proxmoxId))) {
    return NextResponse.json({ error: "Valid proxmoxId required" }, { status: 400 })
  }
  if (action !== "start" && action !== "stop") {
    return NextResponse.json({ error: "action must be 'start' or 'stop'" }, { status: 400 })
  }

  const ssh = requireProxmoxSsh()
  if (!ssh.ok) return NextResponse.json({ error: ssh.error }, { status: 503 })
  const { sshHost, sshPort, sshUser, sshPass } = ssh.creds

  try {
    const resolved = await resolveProxmoxNode(sshHost, sshPort, sshUser, sshPass, requestedNode)
    if (!resolved.ok) {
      return NextResponse.json({ error: resolved.error }, { status: resolved.status })
    }

    await sshExec(
      sshHost,
      sshPort,
      sshUser,
      sshPass,
      ["pvesh", "create", `/nodes/${resolved.node}/qemu/${proxmoxId}/status/${action}`],
    )

    logLuxRouteAction(request, session, {
      detail: `${action} proxmoxId=${proxmoxId} node=${resolved.node}`,
    })
    return finishAdminResponse(NextResponse.json({ ok: true }), admin)
  } catch (err) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "Operation failed" })
    return NextResponse.json(
      { error: logAndSafeError("admin/vm", err, "Operation failed") },
      { status: 500 },
    )
  }
}

export async function DELETE(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { session } = admin

  const proxmoxId = request.nextUrl.searchParams.get("proxmoxId")
  const requestedNode = request.nextUrl.searchParams.get("node")
  if (!proxmoxId || !/^\d+$/.test(proxmoxId) || isNaN(Number(proxmoxId))) {
    return NextResponse.json({ error: "Valid proxmoxId required" }, { status: 400 })
  }

  const ssh = requireProxmoxSsh()
  if (!ssh.ok) return NextResponse.json({ error: ssh.error }, { status: 503 })
  const { sshHost, sshPort, sshUser, sshPass } = ssh.creds

  try {
    const resolved = await resolveProxmoxNode(sshHost, sshPort, sshUser, sshPass, requestedNode)
    if (!resolved.ok) {
      return NextResponse.json({ error: resolved.error }, { status: resolved.status })
    }
    const { node } = resolved

    // Attempt a graceful stop first (ignore failures — VM may already be off)
    await sshExec(
      sshHost,
      sshPort,
      sshUser,
      sshPass,
      ["pvesh", "create", `/nodes/${node}/qemu/${proxmoxId}/status/stop`, "--skiplock", "1"],
    ).catch(() => { /* ignore */ })

    // Brief pause so Proxmox can mark it as stopped before deletion
    await new Promise((r) => setTimeout(r, 2000))

    // Destroy the VM
    await sshExec(
      sshHost,
      sshPort,
      sshUser,
      sshPass,
      ["pvesh", "delete", `/nodes/${node}/qemu/${proxmoxId}`, "--skiplock", "1"],
    )

    logLuxRouteAction(request, session, { detail: `delete proxmoxId=${proxmoxId} node=${node}` })
    return finishAdminResponse(NextResponse.json({ ok: true }), admin)
  } catch (err) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "Operation failed" })
    return NextResponse.json(
      { error: logAndSafeError("admin/vm", err, "Operation failed") },
      { status: 500 },
    )
  }
}
