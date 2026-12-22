import { NextRequest, NextResponse } from "next/server"
import { requireSession } from "@/lib/session/require-session"
import { resolveCptActor } from "@/lib/cpt/actor"
import { cptExerciseView } from "@/lib/cpt/view"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const { id } = await context.params
  const actor = await resolveCptActor(gate.session, request)
  const view = cptExerciseView(actor, id)
  if (!view) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  return NextResponse.json(view)
}
