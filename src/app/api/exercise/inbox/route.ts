import { NextResponse, type NextRequest } from "next/server"
import { canAcknowledgeInject, canSeeInject } from "@/lib/exercise/access"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { getExerciseMember, getExerciseRecord, getExerciseSlot, getExerciseVmByProxmoxId, listExerciseInjects, listExerciseVms } from "@/lib/exercise/store"
import { injectTextForTeam } from "@/lib/exercise/team-text"
import { injectForTeam } from "@/lib/exercise/types"
import { requireSession } from "@/lib/session/require-session"
import { getSettings } from "@/lib/settings/settings-store"

/** Unread notifications for the person using an exercise VM's console. */
export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const none = NextResponse.json({ exerciseId: null, unread: [] })
  if (!getSettings().exerciseEnabled) return none
  const vm = getExerciseVmByProxmoxId(Number(request.nextUrl.searchParams.get("vmId")))
  const exercise = vm ? getExerciseRecord(vm.exerciseId) : null
  if (!exercise) return none
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(exercise.id, actor.username)
  if (!member || (member.cell !== "blue" && member.cell !== "red")) return none
  const team = member.slotId ? getExerciseSlot(member.slotId) : null
  const hosts = team ? listExerciseVms(exercise.id, team.id).filter((v) => member.cell !== "blue" || v.cell === "blue") : []
  const unread = listExerciseInjects(exercise.id)
    .filter((inj) => canSeeInject(false, member.cell, member.slotId, inj) && canAcknowledgeInject(false, member.cell, inj))
    .map((inj) => injectForTeam(inj, member.slotId))
    .filter((inj) => !inj.acknowledgedBy)
    .sort((a, b) => (b.deliveredAt ?? 0) - (a.deliveredAt ?? 0))
    .map((inj) => (team ? injectTextForTeam(inj, team, hosts) : inj))
    .map(({ id, title, body, deliveredAt }) => ({ id, title, body, deliveredAt }))
  return NextResponse.json({ exerciseId: exercise.id, unread })
}
