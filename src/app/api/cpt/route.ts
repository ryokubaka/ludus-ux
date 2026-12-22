import { NextRequest, NextResponse } from "next/server"
import { requireSession } from "@/lib/session/require-session"
import { requireAdmin, finishAdminResponse } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"
import { resolveCptActor } from "@/lib/cpt/actor"
import { createCptExercise } from "@/lib/cpt/store"
import { cptExercisesForActor } from "@/lib/cpt/view"

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const actor = await resolveCptActor(gate.session, request)
  return NextResponse.json({ exercises: cptExercisesForActor(actor), isAdmin: actor.isAdmin })
}

export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const body = await parseJsonBody<{ name?: unknown; rangeId?: unknown }>(request)
  const name = typeof body.name === "string" ? body.name : ""
  const rangeId = typeof body.rangeId === "string" ? body.rangeId : ""
  try {
    const exercise = createCptExercise({ name, rangeId, createdBy: admin.session.username })
    return finishAdminResponse(NextResponse.json({ exercise }), admin)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not create the exercise."
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 400 }), admin)
  }
}
