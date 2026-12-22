import { NextRequest, NextResponse } from "next/server"
import { requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canSeeGrading } from "@/lib/exercise/access"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const actor = await resolveExerciseActor(gate.session, request)
  const memberships = actor.isAdmin ? [] : listExerciseMembershipsForUser(actor.username)
  const cells = [...new Set(memberships.map((row) => row.cell))]
  return NextResponse.json({
    visible: actor.isAdmin || memberships.length > 0,
    isAdmin: actor.isAdmin,
    cells,
    canSeeGrading: actor.isAdmin || memberships.some((row) => canSeeGrading(false, row.cell)),
  })
}
