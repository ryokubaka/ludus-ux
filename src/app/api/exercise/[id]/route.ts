import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canActExerciseWide, canControlExercise, canManageClockAndInjects } from "@/lib/exercise/access"
import {
  deleteExerciseRecord,
  getExerciseMember,
  getExerciseRecord,
  updateExerciseLifecycle,
  updateExerciseSettings,
} from "@/lib/exercise/store"
import { exerciseView } from "@/lib/exercise/view"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  const actor = await resolveExerciseActor(gate.session, request)
  const view = exerciseView(actor, id)
  if (!view) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  return NextResponse.json(view)
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  if (!getExerciseRecord(id)) {
    return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  const exerciseWide = canActExerciseWide(actor.isAdmin, member)
  const body = await parseJsonBody<{
    clockAction?: unknown
    name?: unknown
    description?: unknown
    scenarioId?: unknown
    startingScore?: unknown
    checkIntervalSeconds?: unknown
  }>(request)

  try {
    if (typeof body.clockAction === "string") {
      if (!canManageClockAndInjects(actor.isAdmin, cell) || !exerciseWide) {
        return NextResponse.json({ error: "Only white cell, exercise control, or admins can control the clock." }, { status: 403 })
      }
      const action = body.clockAction
      if (action !== "start" && action !== "pause" && action !== "resume" && action !== "end" && action !== "reset_clock") {
        return NextResponse.json({ error: "clockAction must be start, pause, resume, end, or reset_clock." }, { status: 400 })
      }
      const exercise = updateExerciseLifecycle(id, action)
      logLuxRouteAction(request, gate.session, { detail: `exercise=${id} clockAction=${action}` })
      return NextResponse.json({ exercise })
    }

    if (!canControlExercise(actor.isAdmin, cell) || !exerciseWide) {
      return NextResponse.json({ error: "Only exercise control or LUX admins can update exercise settings." }, { status: 403 })
    }
    const exercise = updateExerciseSettings(id, {
      name: typeof body.name === "string" ? body.name : undefined,
      description: typeof body.description === "string" ? body.description : undefined,
      scenarioId:
        body.scenarioId === null
          ? null
          : typeof body.scenarioId === "string"
            ? body.scenarioId.trim() || null
            : undefined,
      startingScore: body.startingScore != null ? Number(body.startingScore) : undefined,
      checkIntervalSeconds: body.checkIntervalSeconds != null ? Number(body.checkIntervalSeconds) : undefined,
    })
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} updated` })
    return NextResponse.json({ exercise })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not update exercise."
    return NextResponse.json({ error: message }, { status: 400 })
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
  const deleted = deleteExerciseRecord(id)
  if (!deleted) {
    return finishAdminResponse(NextResponse.json({ error: "Exercise not found" }, { status: 404 }), admin)
  }
  logLuxRouteAction(request, admin.session, { detail: `exercise=${id} deleted` })
  return finishAdminResponse(NextResponse.json({ ok: true }), admin)
}
