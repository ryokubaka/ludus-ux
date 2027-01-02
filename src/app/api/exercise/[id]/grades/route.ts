import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canRecordGrade, canSeeGrading, memberCanActOnSlot } from "@/lib/exercise/access"
import { isExerciseClosed } from "@/lib/exercise/platform/closure-state"
import { computeExerciseScoreboard, runExerciseCheckSweep } from "@/lib/exercise/grading-engine"
import {
  clearExerciseGradeOverride,
  getExerciseEffect,
  getExerciseMember,
  getExerciseRecord,
  listExerciseCheckRuns,
  listExerciseGrades,
  recordExerciseGrade,
} from "@/lib/exercise/store"
import { effectHasAutoCheck, isExerciseGradeStatus } from "@/lib/exercise/types"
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
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canSeeGrading(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Grading is not available to this cell." }, { status: 403 })
  }
  const inScope = (row: { slotId: string | null }) => memberCanActOnSlot(actor.isAdmin, member, row.slotId)
  return NextResponse.json({
    grades: listExerciseGrades(id).filter(inScope),
    scoreboard: computeExerciseScoreboard(id).filter(inScope),
    checkRuns: listExerciseCheckRuns(id, 100).filter(inScope),
  })
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canRecordGrade(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Only white cell, exercise control, or LUX admins can record grades." }, { status: 403 })
  }
  if (isExerciseClosed(id)) return NextResponse.json({ error: "This exercise is closed and archived." }, { status: 409 })
  const inScope = (row: { slotId: string | null }) => memberCanActOnSlot(actor.isAdmin, member, row.slotId)
  const outOfScope = NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })

  const body = await parseJsonBody<{
    action?: unknown
    slotId?: unknown
    effectId?: unknown
    status?: unknown
    note?: unknown
  }>(request)

  if (body.action === "run_checks") {
    try {
      const requestedSlotId = typeof body.slotId === "string" && body.slotId.trim() ? body.slotId.trim() : undefined
      if (member?.slotId && requestedSlotId && requestedSlotId !== member.slotId) return outOfScope
      const slotId = member?.slotId ?? requestedSlotId
      const sweep = await runExerciseCheckSweep(id, {
        slotId,
        triggeredBy: actor.username,
        source: "auto",
        force: true,
      })
      logLuxRouteAction(request, gate.session, {
        detail: `exercise=${id} run_checks checked=${sweep.checked} in_effect=${sweep.inEffect} blocked=${sweep.blocked} errors=${sweep.errors}`,
      })
      return NextResponse.json({
        sweep,
        scoreboard: computeExerciseScoreboard(id).filter(inScope),
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not run guest-agent checks."
      logLuxRouteAction(request, gate.session, { outcome: "failure", detail: `exercise=${id} run_checks: ${message}` })
      return NextResponse.json({ error: message }, { status: 500 })
    }
  }

  if (body.action === "clear_override" && typeof body.effectId === "string") {
    const effect = getExerciseEffect(body.effectId)
    if (!effect || effect.exerciseId !== id) return NextResponse.json({ error: "Effect not found." }, { status: 404 })
    if (!inScope(effect)) return outOfScope
    try {
      const grade = clearExerciseGradeOverride(effect.id)
      logLuxRouteAction(request, gate.session, { detail: `exercise=${id} clear_override effect=${effect.id}` })
      return NextResponse.json({ grade, scoreboard: computeExerciseScoreboard(id).filter(inScope) })
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not clear that override." }, { status: 400 })
    }
  }

  if (!isExerciseGradeStatus(body.status) || body.status === "awaiting" || typeof body.effectId !== "string") {
    return NextResponse.json(
      { error: "Grade needs an effectId and status of in_effect, blocked, or unknown." },
      { status: 400 },
    )
  }
  const effect = getExerciseEffect(body.effectId)
  if (effect && effect.exerciseId === id && !inScope(effect)) return outOfScope
  try {
    const grade = recordExerciseGrade({
      exerciseId: id,
      effectId: body.effectId,
      status: body.status,
      recordedBy: actor.username,
      source: "manual",
      override: !!effect && effectHasAutoCheck(effect),
      note: typeof body.note === "string" ? body.note : null,
    })
    logLuxRouteAction(request, gate.session, {
      detail: `exercise=${id} grade effect=${body.effectId} status=${body.status}`,
    })
    return NextResponse.json({ grade, scoreboard: computeExerciseScoreboard(id).filter(inScope) })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not record that grade."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
