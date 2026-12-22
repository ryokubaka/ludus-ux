import "server-only"

import type { NextRequest } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import type { ResolvedSession } from "@/lib/session/session"
import type { ExerciseActor } from "@/lib/exercise/types"
import { normalizeExerciseUsername } from "@/lib/exercise/types"

/** Exercise identity: impersonation acts as the cell user, not as the admin. */
export async function resolveExerciseActor(session: ResolvedSession, request: NextRequest): Promise<ExerciseActor> {
  const liveAdmin = await liveSessionIsAdmin(session)
  const impersonation = await resolveAdminImpersonationFromRequest(session, request)
  const impersonating = !!impersonation?.apiKey
  const username = impersonating
    ? impersonation.ludusPrincipal || impersonation.sshLogin || session.username
    : session.username
  return {
    username: normalizeExerciseUsername(username),
    isAdmin: liveAdmin && !impersonating,
    impersonating,
  }
}
