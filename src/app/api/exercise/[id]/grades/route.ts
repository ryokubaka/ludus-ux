import { NextRequest, NextResponse } from "next/server"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canRecordGrade, canSeeGrading } from "@/lib/exercise/access"
import { computeExerciseScoreboard, runExerciseCheckSweep } from "@/lib/exercise/grading-engine"
import {
  getExerciseMemberCell,
  getExerciseRecord,
  listExerciseCheckRuns,
  listExerciseGrades,
  recordExerciseGrade,
} from "@/lib/exercise/store"
import { isExerciseGradeStatus } from "@/lib/exercise/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const { id } = await context.params
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const cell = actor.isAdmin ? null : getExerciseMemberCell(id, actor.username)
  if (!canSeeGrading(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Grading is not available to this cell." }, { status: 403 })
  }
  return NextResponse.json({
    grades: listExerciseGrades(id),
    scoreboard: computeExerciseScoreboard(id),
    checkRuns: listExerciseCheckRuns(id, 100),
  })
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const { id } = await context.params
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const cell = actor.isAdmin ? null : getExerciseMemberCell(id, actor.username)
  if (!canRecordGrade(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Only white cell, exercise control, or LUX admins can record grades." }, { status: 403 })
  }

  const body = await parseJsonBody<{
    action?: unknown
    slotId?: unknown
    effectId?: unknown
    status?: unknown
    note?: unknown
  }>(request)

  if (body.action === "run_checks") {
    try {
      const slotId = typeof body.slotId === "string" && body.slotId.trim() ? body.slotId.trim() : undefined
      const sweep = await runExerciseCheckSweep(id, {
        slotId,
        triggeredBy: actor.username,
        source: "auto",
      })
      logLuxRouteAction(request, gate.session, {
        detail: `exercise=${id} run_checks checked=${sweep.checked} in_effect=${sweep.inEffect} blocked=${sweep.blocked} errors=${sweep.errors}`,
      })
      return NextResponse.json({
        sweep,
        scoreboard: computeExerciseScoreboard(id),
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not run guest-agent checks."
      logLuxRouteAction(request, gate.session, { outcome: "failure", detail: `exercise=${id} run_checks: ${message}` })
      return NextResponse.json({ error: message }, { status: 500 })
    }
  }

  if (!isExerciseGradeStatus(body.status) || typeof body.effectId !== "string") {
    return NextResponse.json(
      { error: "Grade needs an effectId and status of in_effect, blocked, or unknown." },
      { status: 400 },
    )
  }
  try {
    const grade = recordExerciseGrade({
      exerciseId: id,
      effectId: body.effectId,
      status: body.status,
      recordedBy: actor.username,
      source: "manual",
      note: typeof body.note === "string" ? body.note : null,
    })
    logLuxRouteAction(request, gate.session, {
      detail: `exercise=${id} grade effect=${body.effectId} status=${body.status}`,
    })
    return NextResponse.json({ grade, scoreboard: computeExerciseScoreboard(id) })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not record that grade."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
