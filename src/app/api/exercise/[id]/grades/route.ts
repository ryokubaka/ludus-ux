import { NextRequest, NextResponse } from "next/server"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canRecordGrade, canSeeGrading } from "@/lib/exercise/access"
import { getExerciseRecord, getExerciseMemberCell, listExerciseGrades, recordExerciseGrade } from "@/lib/exercise/store"
import { isExerciseGradeStatus } from "@/lib/exercise/types"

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
  return NextResponse.json({ grades: listExerciseGrades(id) })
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
    return NextResponse.json({ error: "Only white cell or a LUX admin can record a grade." }, { status: 403 })
  }
  const body = await parseJsonBody<{ effectId?: unknown; status?: unknown; note?: unknown }>(request)
  if (!isExerciseGradeStatus(body.status) || typeof body.effectId !== "string") {
    return NextResponse.json({ error: "Grade needs an effect and a status of in_effect or blocked." }, { status: 400 })
  }
  try {
    const grade = recordExerciseGrade({
      exerciseId: id,
      effectId: body.effectId,
      status: body.status,
      recordedBy: actor.username,
      note: typeof body.note === "string" ? body.note : null,
    })
    return NextResponse.json({ grade })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not record that grade."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
