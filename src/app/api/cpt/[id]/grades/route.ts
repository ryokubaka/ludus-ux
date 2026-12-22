import { NextRequest, NextResponse } from "next/server"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveCptActor } from "@/lib/cpt/actor"
import { canRecordGrade, canSeeGrading } from "@/lib/cpt/access"
import { getCptExercise, getCptMemberCell, listCptGrades, recordCptGrade } from "@/lib/cpt/store"
import { isCptGradeStatus } from "@/lib/cpt/types"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const { id } = await context.params
  if (!getCptExercise(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveCptActor(gate.session, request)
  const cell = actor.isAdmin ? null : getCptMemberCell(id, actor.username)
  if (!canSeeGrading(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Grading is not available to this cell." }, { status: 403 })
  }
  return NextResponse.json({ grades: listCptGrades(id) })
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const { id } = await context.params
  if (!getCptExercise(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveCptActor(gate.session, request)
  const cell = actor.isAdmin ? null : getCptMemberCell(id, actor.username)
  if (!canRecordGrade(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Only white cell or a LUX admin can record a grade." }, { status: 403 })
  }
  const body = await parseJsonBody<{ effectId?: unknown; status?: unknown; note?: unknown }>(request)
  if (!isCptGradeStatus(body.status) || typeof body.effectId !== "string") {
    return NextResponse.json({ error: "Grade needs an effect and a status of in_effect or blocked." }, { status: 400 })
  }
  try {
    const grade = recordCptGrade({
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
