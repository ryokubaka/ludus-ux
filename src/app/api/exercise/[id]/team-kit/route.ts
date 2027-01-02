import { NextResponse, type NextRequest } from "next/server"
import { decideExerciseVmAccess, memberCanActOnSlot, teamAccessStatus } from "@/lib/exercise/access"
import { requireSession } from "@/lib/session/require-session"
import { exerciseRouteContext, routeError } from "@/lib/exercise/route-context"
import { getExerciseSlot, listExerciseVms } from "@/lib/exercise/store"
import { buildTeamKit } from "@/lib/exercise/team-kit"
import { loadKitConfig } from "@/lib/exercise/team-kit-store"

/** Tool addresses and blue accounts of one team, for whoever may see that team's blue VMs. */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const ctx = await exerciseRouteContext(gate.session, request, context, { writes: false })
  if (ctx instanceof NextResponse) return ctx
  const { exercise, actor, member, cell } = ctx
  const slot = getExerciseSlot(request.nextUrl.searchParams.get("slotId") ?? member?.slotId ?? "")
  if (!slot || slot.exerciseId !== exercise.id) return routeError("Team not found.", 404)
  const access = decideExerciseVmAccess({
    isAdmin: actor.isAdmin,
    cell,
    vmCell: "blue",
    action: "list",
    memberSlotId: member?.slotId ?? null,
    vmSlotId: slot.id,
    exerciseStatus: teamAccessStatus(exercise.status, slot),
    accessPolicy: exercise.accessPolicy,
  })
  if (!access.allowed || !memberCanActOnSlot(actor.isAdmin, member, slot.id)) return routeError("This team's tools are not available to you now.", 403)
  const kit = buildTeamKit(listExerciseVms(exercise.id, slot.id), await loadKitConfig(slot.rangeId, ctx.adminKey))
  return NextResponse.json({ kit }, { headers: { "Cache-Control": "private, no-store" } })
}
