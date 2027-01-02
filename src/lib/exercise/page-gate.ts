import "server-only"

import { cookies } from "next/headers"
import { redirect } from "next/navigation"
import { hasExerciseMembers } from "@/lib/exercise/identity"
import { FULL_NAV_COOKIE } from "@/lib/exercise/nav-cookie"
import { isExerciseOnlyUser } from "@/lib/exercise/participant-nav"
import type { ResolvedSession } from "@/lib/session/session"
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

/** Send exercise members with no range of their own to their exercise. */
export async function redirectExerciseOnlyUser(session: ResolvedSession | null): Promise<void> {
  if (!session || !getSettings().exerciseEnabled || !hasExerciseMembers()) return
  if ((await cookies()).get(FULL_NAV_COOKIE)?.value === "1") return
  if (session.isAdmin && !session.impersonationApiKey) return
  const actor = await resolveExerciseActorFromLayoutSession(session)
  if (actor.isAdmin || listExerciseMembershipsForUser(actor.username).length === 0) return
  if (await isExerciseOnlyUser(session.impersonationApiKey || session.apiKey)) redirect("/exercise")
}
