import { NextRequest, NextResponse } from "next/server"
import { requireSession } from "@/lib/session/require-session"
import { getSettings } from "@/lib/settings/settings-store"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canSeeGrading } from "@/lib/exercise/access"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { isExerciseOnlyUser } from "@/lib/exercise/participant-nav"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  if (!getSettings().exerciseEnabled) {
    return NextResponse.json({
      enabled: false,
      visible: false,
      isAdmin: false,
      cells: [],
      canSeeGrading: false,
    })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const memberships = actor.isAdmin ? [] : listExerciseMembershipsForUser(actor.username)
  const cells = [...new Set(memberships.map((row) => row.cell))]
  let exerciseOnly = false
  if (memberships.length > 0) {
    const impersonation = actor.impersonating ? await resolveAdminImpersonationFromRequest(gate.session, request) : null
    exerciseOnly = await isExerciseOnlyUser(actor.impersonating ? impersonation?.apiKey : gate.session.apiKey)
  }
  return NextResponse.json({
    exerciseOnly,
    enabled: true,
    visible: actor.isAdmin || memberships.length > 0,
    isAdmin: actor.isAdmin,
    cells,
    canSeeGrading: actor.isAdmin || memberships.some((row) => canSeeGrading(false, row.cell)),
  })
}
