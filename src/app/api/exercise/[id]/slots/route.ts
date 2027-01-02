import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"
import { checkCloneSource } from "@/lib/exercise/platform/clone-source"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { assertExerciseHotcloneAllowed } from "@/lib/exercise/hotclone-support"
import { assertRangesAttachable } from "@/lib/exercise/range-attach"
import { createExerciseSlot, getExerciseRecord } from "@/lib/exercise/store"
import { invalidateExercisePresence } from "@/lib/exercise/range-presence"
import { isExerciseCalderaTransport } from "@/lib/exercise/types"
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
    name?: unknown
    rangeId?: unknown
    blueprintId?: unknown
    hotcloneSourceId?: unknown
    cleanSnapshotName?: unknown
    calderaUrl?: unknown
    calderaApiKey?: unknown
    calderaTransport?: unknown
    calderaVmProxmoxId?: unknown
  }>(request)

  try {
    let cloneBlueprint: string | undefined
    if (typeof body.hotcloneSourceId === "string" && body.hotcloneSourceId.trim()) {
      assertExerciseHotcloneAllowed()
      const check = await checkCloneSource(body.hotcloneSourceId.trim(), resolveExerciseLudusApiKey(admin.session.apiKey))
      if (check.problem) throw new Error(check.problem)
      cloneBlueprint = check.blueprintId ?? undefined
    }
    if (typeof body.rangeId === "string") await assertRangesAttachable([body.rangeId], admin.session.apiKey)
    const slot = createExerciseSlot({
      exerciseId: id,
      name: typeof body.name === "string" ? body.name : "",
      rangeId: typeof body.rangeId === "string" ? body.rangeId : "",
      blueprintId: cloneBlueprint ?? (typeof body.blueprintId === "string" ? body.blueprintId : undefined),
      hotcloneSourceId: typeof body.hotcloneSourceId === "string" && body.hotcloneSourceId.trim() ? body.hotcloneSourceId.trim() : null,
      cleanSnapshotName: typeof body.cleanSnapshotName === "string" ? body.cleanSnapshotName : undefined,
      calderaUrl: typeof body.calderaUrl === "string" ? body.calderaUrl : null,
      calderaApiKey: typeof body.calderaApiKey === "string" ? body.calderaApiKey : null,
      calderaTransport: isExerciseCalderaTransport(body.calderaTransport) ? body.calderaTransport : "guest_agent",
      calderaVmProxmoxId:
        body.calderaVmProxmoxId != null && body.calderaVmProxmoxId !== ""
          ? Number(body.calderaVmProxmoxId)
          : null,
    })
    // The next view reads the new slot's range from Ludus.
    invalidateExercisePresence(id)
    logLuxRouteAction(request, admin.session, { detail: `exercise=${id} slot=${slot.id} range=${slot.rangeId}` })
    return finishAdminResponse(NextResponse.json({ slot }), admin)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not create slot."
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 400 }), admin)
  }
}
