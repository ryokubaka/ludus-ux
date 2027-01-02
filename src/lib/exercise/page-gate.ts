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
import { PARTICIPANT_COOKIE, PARTICIPANT_LOGIN_PAGE } from "@/lib/exercise/platform/access-policy"
import { getLayoutParticipant } from "@/lib/exercise/platform/participant-session"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"

async function participantOrLogin() {
  const participant = await getLayoutParticipant()
  if (participant) return participant
  redirect((await cookies()).has(PARTICIPANT_COOKIE) ? `${PARTICIPANT_LOGIN_PAGE}?ended=1` : "/login")
}

export async function requireExercisePage(): Promise<void> {
  const { resolved } = await getLayoutSession()
  if (!resolved) {
    await participantOrLogin()
    return
  }
  if (!getSettings().exerciseEnabled) redirect("/")
  const actor = await resolveExerciseActorFromLayoutSession(resolved)
  if (actor.isAdmin) return
  if (listExerciseMembershipsForUser(actor.username).length === 0) redirect("/")
}

export async function requireExerciseGradingPage(): Promise<void> {
  const { resolved } = await getLayoutSession()
  if (!resolved) {
    const participant = await participantOrLogin()
    if (!canSeeGrading(false, participant.cell)) redirect("/exercise")
    return
  }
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
