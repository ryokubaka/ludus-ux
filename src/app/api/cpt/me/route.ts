import { NextRequest, NextResponse } from "next/server"
import { requireSession } from "@/lib/session/require-session"
import { resolveCptActor } from "@/lib/cpt/actor"
import { canSeeGrading } from "@/lib/cpt/access"
import { listCptMembershipsForUser } from "@/lib/cpt/store"

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const actor = await resolveCptActor(gate.session, request)
  const memberships = actor.isAdmin ? [] : listCptMembershipsForUser(actor.username)
  const cells = [...new Set(memberships.map((row) => row.cell))]
  return NextResponse.json({
    visible: actor.isAdmin || memberships.length > 0,
    isAdmin: actor.isAdmin,
    cells,
    canSeeGrading: actor.isAdmin || memberships.some((row) => canSeeGrading(false, row.cell)),
  })
}
