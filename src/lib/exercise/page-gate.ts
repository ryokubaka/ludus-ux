import "server-only"

import { redirect } from "next/navigation"
import { getLayoutSession } from "@/lib/session/session-layout"
import { resolveLudusIsAdmin } from "@/lib/session/session-admin-check"
import { canSeeGrading } from "@/lib/exercise/access"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"
import { normalizeExerciseUsername } from "@/lib/exercise/types"

export async function requireExercisePage(): Promise<void> {
  const { resolved } = await getLayoutSession()
  if (!resolved) redirect("/login")
  const liveAdmin = await resolveLudusIsAdmin(resolved)
  const impersonating = !!resolved.impersonationApiKey
  if (liveAdmin && !impersonating) return
  const username = impersonating
    ? resolved.impersonationUserId || resolved.username
    : resolved.username
  if (listExerciseMembershipsForUser(normalizeExerciseUsername(username)).length === 0) redirect("/")
}

export async function requireExerciseGradingPage(): Promise<void> {
  const { resolved } = await getLayoutSession()
  if (!resolved) redirect("/login")
  const liveAdmin = await resolveLudusIsAdmin(resolved)
  const impersonating = !!resolved.impersonationApiKey
  if (liveAdmin && !impersonating) return
  const username = impersonating
    ? resolved.impersonationUserId || resolved.username
    : resolved.username
  const memberships = listExerciseMembershipsForUser(normalizeExerciseUsername(username))
  if (!memberships.some((row) => canSeeGrading(false, row.cell))) redirect("/exercise")
}
