import { NextRequest, NextResponse } from "next/server"
import { requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { exerciseView } from "@/lib/exercise/view"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const { id } = await context.params
  const actor = await resolveExerciseActor(gate.session, request)
  const view = exerciseView(actor, id)
  if (!view) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  return NextResponse.json(view)
}
