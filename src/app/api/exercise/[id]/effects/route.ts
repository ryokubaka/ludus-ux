import { NextRequest, NextResponse } from "next/server"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canChooseEffect, canSeeEffects } from "@/lib/exercise/access"
import { chooseExerciseEffect, getExerciseRecord, getExerciseMemberCell, listExerciseEffects } from "@/lib/exercise/store"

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
  if (!canSeeEffects(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Effects are not available to this cell." }, { status: 403 })
  }
  return NextResponse.json({ effects: listExerciseEffects(id) })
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
  if (!canChooseEffect(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Only red cell can choose an effect." }, { status: 403 })
  }
  const body = await parseJsonBody<{ catalogId?: unknown; targetProxmoxId?: unknown }>(request)
  try {
    const effect = chooseExerciseEffect({
      exerciseId: id,
      catalogId: typeof body.catalogId === "string" ? body.catalogId : "",
      chosenBy: actor.username,
      targetProxmoxId:
        body.targetProxmoxId == null || body.targetProxmoxId === ""
          ? null
          : Number(body.targetProxmoxId),
    })
    return NextResponse.json({ effect })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not record that effect."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
