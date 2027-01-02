import { NextRequest, NextResponse } from "next/server"
import { canManageExercise, canSeeWhiteViews, memberCanActOnSlot } from "@/lib/exercise/access"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { readSlotDeployReport } from "@/lib/exercise/deploy-log"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { getExerciseMember, getExerciseRecord, getExerciseSlot } from "@/lib/exercise/store"
import { requireSession } from "@/lib/session/require-session"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string; slotId: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id, slotId } = await context.params
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.exerciseId !== id) {
    return NextResponse.json({ error: "Slot not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  // A deploy log names every VM in the range, red ones included.
  if (!canSeeWhiteViews(actor.isAdmin, cell) || !memberCanActOnSlot(actor.isAdmin, member, slotId)) {
    return NextResponse.json(
      { error: "Deploy logs are for white cell, exercise control, and admins." },
      { status: 403 },
    )
  }
  const report = await readSlotDeployReport(slot)
  return NextResponse.json(canManageExercise(actor.isAdmin) ? report : { ...report, excerpt: [] })
}
