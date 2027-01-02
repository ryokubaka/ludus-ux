import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"
import { isExerciseVmCell, isExerciseVmOs, isExerciseVmZone } from "@/lib/exercise/types"
import { getExerciseRecord, getExerciseVmByProxmoxId, removeExerciseVm, upsertExerciseVm } from "@/lib/exercise/store"
import { revokeExerciseVncSessions } from "@/lib/proxmox/vnc-token-store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  const { id } = await context.params
  if (!getExerciseRecord(id)) {
    return finishAdminResponse(NextResponse.json({ error: "Exercise not found" }, { status: 404 }), admin)
  }
  const body = await parseJsonBody<{
    slotId?: unknown
    proxmoxId?: unknown
    ludusId?: unknown
    name?: unknown
    ip?: unknown
    vlan?: unknown
    os?: unknown
    zone?: unknown
    roleTag?: unknown
    cell?: unknown
  }>(request)
  if (!isExerciseVmCell(body.cell)) {
    return finishAdminResponse(NextResponse.json({ error: "VM cell must be blue or red." }, { status: 400 }), admin)
  }
  try {
    const before = getExerciseVmByProxmoxId(Number(body.proxmoxId))
    const vm = upsertExerciseVm({
      exerciseId: id,
      slotId: typeof body.slotId === "string" && body.slotId.trim() ? body.slotId.trim() : undefined,
      proxmoxId: Number(body.proxmoxId),
      ludusId: body.ludusId == null || body.ludusId === "" ? null : Number(body.ludusId),
      name: typeof body.name === "string" ? body.name : "",
      ip: typeof body.ip === "string" ? body.ip : null,
      vlan: body.vlan == null || body.vlan === "" ? null : Number(body.vlan),
      os: isExerciseVmOs(body.os) ? body.os : undefined,
      zone: isExerciseVmZone(body.zone) ? body.zone : undefined,
      roleTag:
        typeof body.roleTag === "string"
          ? body.roleTag
          : body.roleTag === null || before?.roleTag === "unassigned"
            ? null
            : undefined,
      cell: body.cell,
      manualMapping: true,
    })
    if (before && before.cell !== vm.cell) {
      revokeExerciseVncSessions(id, (s) => s.vmid === String(vm.proxmoxId) && !!s.exerciseCell, "Access to this VM changed")
    }
    logLuxRouteAction(request, admin.session, { detail: `exercise=${id} vm=${vm.proxmoxId} cell=${vm.cell}` })
    return finishAdminResponse(NextResponse.json({ vm }), admin)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not map that VM."
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 400 }), admin)
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  const { id } = await context.params
  const proxmoxId = Number(request.nextUrl.searchParams.get("proxmoxId"))
  if (!Number.isInteger(proxmoxId)) {
    return finishAdminResponse(NextResponse.json({ error: "proxmoxId is required." }, { status: 400 }), admin)
  }
  removeExerciseVm(id, proxmoxId)
  revokeExerciseVncSessions(id, (s) => s.vmid === String(proxmoxId) && !!s.exerciseCell, "This VM was removed from the exercise")
  logLuxRouteAction(request, admin.session, { detail: `exercise=${id} unmap_vm=${proxmoxId}` })
  return finishAdminResponse(NextResponse.json({ ok: true }), admin)
}
