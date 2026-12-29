import "server-only"

import { redirect } from "next/navigation"
import { getLayoutSession } from "@/lib/session/session-layout"
import { getSettings } from "@/lib/settings/settings-store"
import { resolveExerciseActorFromLayoutSession } from "@/lib/exercise/actor"
import { canSeeGrading } from "@/lib/exercise/access"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"

export async function requireExercisePage(): Promise<void> {
  const { resolved } = await getLayoutSession()
  if (!resolved) redirect("/login")
  if (!getSettings().exerciseEnabled) redirect("/")
  const actor = await resolveExerciseActorFromLayoutSession(resolved)
  if (actor.isAdmin) return
  if (listExerciseMembershipsForUser(actor.username).length === 0) redirect("/")
}

export async function requireExerciseGradingPage(): Promise<void> {
  const { resolved } = await getLayoutSession()
  if (!resolved) redirect("/login")
  if (!getSettings().exerciseEnabled) redirect("/")
  const actor = await resolveExerciseActorFromLayoutSession(resolved)
  if (actor.isAdmin) return
  const memberships = listExerciseMembershipsForUser(actor.username)
  if (!memberships.some((row) => canSeeGrading(false, row.cell))) redirect("/exercise")
}
