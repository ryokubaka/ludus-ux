import { NextRequest, NextResponse } from "next/server"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { requireAdmin, finishAdminResponse } from "@/lib/session/require-admin"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { createExerciseRecord } from "@/lib/exercise/store"
import { exercisesForActor } from "@/lib/exercise/view"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const actor = await resolveExerciseActor(gate.session, request)
  return NextResponse.json({ exercises: exercisesForActor(actor), isAdmin: actor.isAdmin })
}

export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const body = await parseJsonBody<{
    name?: unknown
    description?: unknown
    rangeId?: unknown
    initialSlotName?: unknown
    scenarioId?: unknown
    startingScore?: unknown
    checkIntervalSeconds?: unknown
  }>(request)
  const name = typeof body.name === "string" ? body.name : ""
  const rangeId = typeof body.rangeId === "string" ? body.rangeId : ""
  try {
    const exercise = createExerciseRecord({
      name,
      description: typeof body.description === "string" ? body.description : "",
      rangeId: rangeId || undefined,
      initialSlotName: typeof body.initialSlotName === "string" ? body.initialSlotName : undefined,
      scenarioId: typeof body.scenarioId === "string" && body.scenarioId.trim() ? body.scenarioId.trim() : null,
      startingScore: body.startingScore != null ? Number(body.startingScore) : undefined,
      checkIntervalSeconds: body.checkIntervalSeconds != null ? Number(body.checkIntervalSeconds) : undefined,
      createdBy: admin.session.username,
    })
    logLuxRouteAction(request, admin.session, { detail: `exercise=${exercise.id} name=${exercise.name}` })
    return finishAdminResponse(NextResponse.json({ exercise }), admin)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not create the exercise."
    logLuxRouteAction(request, admin.session, { outcome: "failure", detail: message })
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 400 }), admin)
  }
}
