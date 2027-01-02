import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"
import { assertExerciseHotcloneAllowed } from "@/lib/exercise/hotclone-support"
import { revokeExerciseVncSessions } from "@/lib/proxmox/vnc-token-store"
import {
  deleteExerciseSlot,
  getExerciseSlot,
  listExerciseVms,
  updateExerciseSlot,
} from "@/lib/exercise/store"
import {
  cancelQueuedDeploy,
  ensureExerciseSlotTestingMode,
  provisionExerciseSlotRange,
  resetExerciseSlotToClean,
  snapshotExerciseSlotClean,
  syncSlotVmsFromLudus,
} from "@/lib/exercise/slot-lifecycle"
import { invalidateExercisePresence } from "@/lib/exercise/range-presence"
import { isExerciseCalderaTransport, isExerciseSlotStatus } from "@/lib/exercise/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string; slotId: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  const { id, slotId } = await context.params
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.exerciseId !== id) {
    return finishAdminResponse(NextResponse.json({ error: "Slot not found" }, { status: 404 }), admin)
  }

  const body = await parseJsonBody<{
    name?: unknown
    blueprintId?: unknown
    hotcloneSourceId?: unknown
    cleanSnapshotName?: unknown
    calderaUrl?: unknown
    calderaApiKey?: unknown
    calderaTransport?: unknown
    calderaVmProxmoxId?: unknown
    status?: unknown
  }>(request)

  try {
    if (typeof body.hotcloneSourceId === "string" && body.hotcloneSourceId.trim()) assertExerciseHotcloneAllowed()
    const updated = updateExerciseSlot(slotId, {
      name: typeof body.name === "string" ? body.name : undefined,
      blueprintId: typeof body.blueprintId === "string" ? body.blueprintId : undefined,
      hotcloneSourceId:
        body.hotcloneSourceId === null
          ? null
          : typeof body.hotcloneSourceId === "string"
            ? body.hotcloneSourceId.trim() || null
            : undefined,
      cleanSnapshotName: typeof body.cleanSnapshotName === "string" ? body.cleanSnapshotName : undefined,
      calderaUrl:
        body.calderaUrl === null ? null : typeof body.calderaUrl === "string" ? body.calderaUrl : undefined,
      calderaApiKey:
        body.calderaApiKey === null
          ? null
          : typeof body.calderaApiKey === "string" && body.calderaApiKey.trim() !== ""
            ? body.calderaApiKey
            : undefined,
      calderaTransport: isExerciseCalderaTransport(body.calderaTransport) ? body.calderaTransport : undefined,
      calderaVmProxmoxId:
        body.calderaVmProxmoxId === null
          ? null
          : body.calderaVmProxmoxId != null && body.calderaVmProxmoxId !== ""
            ? Number(body.calderaVmProxmoxId)
            : undefined,
      status: isExerciseSlotStatus(body.status) ? body.status : undefined,
    })
    logLuxRouteAction(request, admin.session, { detail: `exercise=${id} slot=${slotId} updated` })
    return finishAdminResponse(NextResponse.json({ slot: updated }), admin)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not update slot."
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 400 }), admin)
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; slotId: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  const { id, slotId } = await context.params
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.exerciseId !== id) {
    return finishAdminResponse(NextResponse.json({ error: "Slot not found" }, { status: 404 }), admin)
  }

  const body = await parseJsonBody<{ action?: unknown }>(request)
  const action = typeof body.action === "string" ? body.action : ""
  const fallbackKey = admin.session.apiKey

  try {
    if (action === "sync_vms") {
      const result = await syncSlotVmsFromLudus(slot, fallbackKey, { manual: true })
      logLuxRouteAction(request, admin.session, { detail: `slot=${slotId} sync_vms count=${result.synced.length}` })
      return finishAdminResponse(NextResponse.json(result), admin)
    }
    if (action === "provision") {
      const result = await provisionExerciseSlotRange(slot, fallbackKey, admin.session.username)
      logLuxRouteAction(request, admin.session, {
        detail: `slot=${slotId} provision${result.hotcloneJobId ? ` hotclone_job=${result.hotcloneJobId}` : ""}`,
      })
      return finishAdminResponse(NextResponse.json(result), admin)
    }
    if (action === "cancel_queued") {
      const updated = cancelQueuedDeploy(slot)
      logLuxRouteAction(request, admin.session, { detail: `slot=${slotId} cancel_queued` })
      return finishAdminResponse(NextResponse.json({ slot: updated }), admin)
    }
    if (action === "clean_snapshot") {
      const result = await snapshotExerciseSlotClean(slot, fallbackKey)
      logLuxRouteAction(request, admin.session, { detail: `slot=${slotId} clean_snapshot` })
      return finishAdminResponse(NextResponse.json(result), admin)
    }
    if (action === "reset") {
      const result = await resetExerciseSlotToClean(slot, fallbackKey)
      logLuxRouteAction(request, admin.session, { detail: `slot=${slotId} reset` })
      return finishAdminResponse(NextResponse.json(result), admin)
    }
    if (action === "enable_testing") {
      const result = await ensureExerciseSlotTestingMode(slot, fallbackKey)
      logLuxRouteAction(request, admin.session, {
        outcome: result.ok ? "success" : "failure",
        detail: `slot=${slotId} enable_testing ok=${result.ok}${result.error ? ` err=${result.error}` : ""}`,
      })
      if (!result.ok) {
        return finishAdminResponse(
          NextResponse.json({ error: result.error || "Could not enable testing mode.", ...result }, { status: 502 }),
          admin,
        )
      }
      return finishAdminResponse(NextResponse.json(result), admin)
    }
    return finishAdminResponse(
      NextResponse.json(
        { error: "Action must be sync_vms, provision, cancel_queued, clean_snapshot, reset, or enable_testing." },
        { status: 400 },
      ),
      admin,
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : "Slot operation failed."
    logLuxRouteAction(request, admin.session, { outcome: "failure", detail: `slot=${slotId} ${action}: ${message}` })
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 500 }), admin)
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string; slotId: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  const { id, slotId } = await context.params
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.exerciseId !== id) {
    return finishAdminResponse(NextResponse.json({ error: "Slot not found" }, { status: 404 }), admin)
  }
  const vmids = new Set(listExerciseVms(id, slotId).map((vm) => String(vm.proxmoxId)))
  deleteExerciseSlot(slotId)
  revokeExerciseVncSessions(id, (s) => !!s.vmid && vmids.has(s.vmid), "This team was removed from the exercise")
  invalidateExercisePresence(id)
  logLuxRouteAction(request, admin.session, { detail: `exercise=${id} slot=${slotId} deleted` })
  return finishAdminResponse(NextResponse.json({ ok: true }), admin)
}
