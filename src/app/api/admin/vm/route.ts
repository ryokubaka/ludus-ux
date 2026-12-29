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
import { hotcloneRangeGuard, type HotcloneGuardAction, type HotcloneGuardResult } from "@/lib/hotclone/guard"
import { settleRollback } from "@/lib/hotclone/rollback-settle"
import { listActiveJobs, listSourcesInternal, listUnresolvedRollbacks } from "@/lib/hotclone/store"
import type { HotcloneDeployState, HotcloneSourceConvertState } from "@/lib/hotclone/types"
import { revalidateLudusAdminMutation } from "@/lib/ludus/ludus-cache-revalidate"
import { invalidateInProcessLudusCachesAfterMutation } from "@/lib/ludus/ludus-swr-invalidate"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { requireProxmoxSsh } from "@/lib/ssh/root-ssh-auth"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

function invalidateVmCaches(apiKey?: string): void {
  try {
    revalidateLudusAdminMutation()
  } catch {
    // Outside Next.js request store (e.g. unit tests)
  }
  try {
    invalidateInProcessLudusCachesAfterMutation(apiKey)
  } catch {
    // Non-fatal
  }
}

/**
 * Guard against mutating or destroying a VM that belongs to a protected Hot Clone
 * source range, a range targeted by an active Hot Clone job, or a job whose rollback left it.
 */
async function checkHotcloneVmGuard(
  proxmoxId: number,
  explicitRangeId: string | null,
  sshHost: string,
  sshPort: number,
  sshUser: string,
  sshPass: string,
  action: HotcloneGuardAction,
): Promise<HotcloneGuardResult> {
  if (explicitRangeId?.trim()) {
    const direct = hotcloneRangeGuard(explicitRangeId.trim(), action)
    if (!direct.allowed) return direct
  }

  const destructive = action === "destroy_vm"
  const unresolved = (why: string): HotcloneGuardResult => destructive
    ? { allowed: false, status: 409, code: "target_busy", error: `${why} VM ${proxmoxId} was not deleted. Try again after the Hot Clone jobs end.` }
    : { allowed: true }

  let jobs: ReturnType<typeof listActiveJobs>
  let hasSource: boolean
  let leftovers: ReturnType<typeof listUnresolvedRollbacks>
  try {
    const sources = listSourcesInternal()
    hasSource = sources.length > 0
    for (const source of sources) {
      if (source.facts?.vms.some((v) => v.vmid === proxmoxId)) {
        const guard = hotcloneRangeGuard(source.rangeId, action)
        if (!guard.allowed) return guard
      }
    }
    jobs = listActiveJobs()
    await Promise.all(listUnresolvedRollbacks().map(settleRollback))
    leftovers = listUnresolvedRollbacks()
  } catch {
    return unresolved("LUX could not read its Hot Clone records.")
  }
  for (const job of jobs) {
    if (cloneJobState(job).targetVmids?.includes(proxmoxId)) {
      return {
        allowed: false,
        status: 409,
        code: "target_busy",
        error: `A Hot Clone job is using VM ${proxmoxId}${job.targetRangeId ? ` for ${job.targetRangeId}` : ""}.`,
      }
    }
  }
  if (jobs.length === 0 && !hasSource && leftovers.length === 0) return { allowed: true }

  // Sources and targets whose VM IDs are not recorded yet: the VM's Proxmox pool is the Ludus rangeID.
  let match: { vmid?: number; pool?: string; name?: string } | undefined
  try {
    const resourcesJson = await sshExec(
      sshHost,
      sshPort,
      sshUser,
      sshPass,
      ["pvesh", "get", "/cluster/resources", "--type", "vm", "--output-format", "json"],
    )
    const resources = JSON.parse(resourcesJson) as Array<{ vmid?: number; pool?: string; name?: string }>
    match = Array.isArray(resources) ? resources.find((r) => Number(r.vmid) === proxmoxId) : undefined
  } catch {
    match = undefined
  }
  if (!match) return unresolved("LUX could not find which range this VM belongs to.")
  const name = match.name?.trim() ?? ""
  for (const job of leftovers) {
    if (job.hostJobEnded && !destructive) continue
    const recorded = job.vms?.find((vm) => vm.vmid === proxmoxId)
    // Another name means the job's VM is gone and Proxmox gave its ID to a new one.
    if (!recorded || (name && recorded.name && name !== recorded.name)) continue
    const range = job.targetRangeId ? ` for ${job.targetRangeId}` : ""
    return {
      allowed: false,
      status: 409,
      code: "target_busy",
      error: `The rollback of a Hot Clone job${range} failed and may have left VM ${proxmoxId}. Check it in Proxmox and remove it there if you no longer need it.`,
    }
  }
  const pool = match.pool?.trim()
  if (pool) return hotcloneRangeGuard(pool, action)
  // A clone gets its pool late. With a host job whose VM IDs are not saved, this may be one of its VMs.
  if (jobs.some((job) => cloneJobState(job).hostJobUuid && !cloneJobState(job).targetVmids?.length)) {
    return unresolved("A Hot Clone job is starting and this VM has no pool yet.")
  }
  if (leftovers.some((job) => !job.hostJobEnded && !job.vms && (!name || name.startsWith(`${job.targetRangeId}-`)))) {
    return unresolved("The rollback of a Hot Clone job failed, its host job may still run, and this VM has no pool.")
  }
  return { allowed: true }
}

/** Deploy and conversion jobs record the VMs they make under the same fields. */
function cloneJobState(job: { state: unknown }): Pick<HotcloneDeployState & HotcloneSourceConvertState, "hostJobUuid" | "targetVmids"> {
  return (job.state ?? {}) as HotcloneDeployState & HotcloneSourceConvertState
}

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
  const explicitRangeId =
    request.nextUrl.searchParams.get("rangeID") || request.nextUrl.searchParams.get("rangeId")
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

    const hcGuard = await checkHotcloneVmGuard(
      Number(proxmoxId),
      explicitRangeId,
      sshHost,
      sshPort,
      sshUser,
      sshPass,
      "deploy",
    )
    if (!hcGuard.allowed) {
      logLuxRouteAction(request, session, {
        outcome: "failure",
        detail: `${hcGuard.code} ${action} proxmoxId=${proxmoxId}`,
      })
      return finishAdminResponse(
        NextResponse.json({ error: hcGuard.error, code: hcGuard.code }, { status: hcGuard.status }),
        admin,
      )
    }

    await sshExec(
      sshHost,
      sshPort,
      sshUser,
      sshPass,
      ["pvesh", "create", `/nodes/${resolved.node}/qemu/${proxmoxId}/status/${action}`],
    )

    invalidateVmCaches(session.apiKey)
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
  const explicitRangeId =
    request.nextUrl.searchParams.get("rangeID") || request.nextUrl.searchParams.get("rangeId")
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

    const hcGuard = await checkHotcloneVmGuard(
      Number(proxmoxId),
      explicitRangeId,
      sshHost,
      sshPort,
      sshUser,
      sshPass,
      "destroy_vm",
    )
    if (!hcGuard.allowed) {
      logLuxRouteAction(request, session, {
        outcome: "failure",
        detail: `${hcGuard.code} delete proxmoxId=${proxmoxId}`,
      })
      return finishAdminResponse(
        NextResponse.json({ error: hcGuard.error, code: hcGuard.code }, { status: hcGuard.status }),
        admin,
      )
    }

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

    invalidateVmCaches(session.apiKey)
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
