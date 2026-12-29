import { NextRequest, NextResponse } from "next/server"
import { requireSession } from "@/lib/session/require-session"
import { isNumericId } from "@/lib/core/validate-id"
import { getSettings } from "@/lib/settings/settings-store"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { denyExerciseConsoleIfNeeded } from "@/lib/exercise/guard"
import { listConsoleVmsForActor } from "@/lib/exercise/view"

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const vmId = request.nextUrl.searchParams.get("vmId")
  if (!vmId) {
    if (!getSettings().exerciseEnabled) {
      return NextResponse.json({ vms: [] })
    }
    const actor = await resolveExerciseActor(gate.session, request)
    return NextResponse.json({ vms: listConsoleVmsForActor(actor) })
  }
  if (!isNumericId(vmId)) {
    return NextResponse.json({ error: "vmId must be a numeric VM identifier" }, { status: 400 })
  }
  const decision = await denyExerciseConsoleIfNeeded(gate.session, request, Number(vmId), "console")
  if (decision.response) return decision.response
  return NextResponse.json({
    allowed: true,
    viewOnly: decision.viewOnly,
    isExerciseVm: decision.isExerciseVm,
  })
}
