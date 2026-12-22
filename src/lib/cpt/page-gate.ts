import "server-only"

import { redirect } from "next/navigation"
import { getLayoutSession } from "@/lib/session/session-layout"
import { resolveLudusIsAdmin } from "@/lib/session/session-admin-check"
import { canSeeGrading } from "@/lib/cpt/access"
import { listCptMembershipsForUser } from "@/lib/cpt/store"
import { normalizeCptUsername } from "@/lib/cpt/types"

export async function requireCptPage(): Promise<void> {
  const { resolved } = await getLayoutSession()
  if (!resolved) redirect("/login")
  const liveAdmin = await resolveLudusIsAdmin(resolved)
  const impersonating = !!resolved.impersonationApiKey
  if (liveAdmin && !impersonating) return
  const username = impersonating
    ? resolved.impersonationUserId || resolved.username
    : resolved.username
  if (listCptMembershipsForUser(normalizeCptUsername(username)).length === 0) redirect("/")
}

export async function requireCptGradingPage(): Promise<void> {
  const { resolved } = await getLayoutSession()
  if (!resolved) redirect("/login")
  const liveAdmin = await resolveLudusIsAdmin(resolved)
  const impersonating = !!resolved.impersonationApiKey
  if (liveAdmin && !impersonating) return
  const username = impersonating
    ? resolved.impersonationUserId || resolved.username
    : resolved.username
  const memberships = listCptMembershipsForUser(normalizeCptUsername(username))
  if (!memberships.some((row) => canSeeGrading(false, row.cell))) redirect("/cpt")
}
