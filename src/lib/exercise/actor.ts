import "server-only"

import type { NextRequest } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin, resolveLudusIsAdmin } from "@/lib/session/session-admin-check"
import type { ResolvedSession } from "@/lib/session/session"
import type { ExerciseActor } from "@/lib/exercise/types"
import { normalizeExerciseUsername } from "@/lib/exercise/types"

/**
 * Resolve exercise identity for API route handlers.
 * Impersonation acts as the impersonated cell user, never as the admin.
 */
export async function resolveExerciseActor(
  session: ResolvedSession,
  request: NextRequest,
): Promise<ExerciseActor> {
  const liveAdmin = await liveSessionIsAdmin(session)
  const impersonation = await resolveAdminImpersonationFromRequest(session, request)
  const impersonating = !!impersonation?.apiKey
  const username = impersonating
    ? impersonation.ludusPrincipal || impersonation.sshLogin || session.impersonationUserId || session.username
    : session.username
  return {
    username: normalizeExerciseUsername(username),
    isAdmin: liveAdmin && !impersonating,
    impersonating,
  }
}

/**
 * Resolve exercise identity for Server Component page gates (where NextRequest
 * is unavailable). Uses the exact same precedence rule as `resolveExerciseActor`.
 */
export async function resolveExerciseActorFromLayoutSession(
  session: ResolvedSession,
): Promise<ExerciseActor> {
  const liveAdmin = await resolveLudusIsAdmin(session)
  const impersonating = !!session.impersonationApiKey
  const username = impersonating
    ? session.impersonationUserId || session.impersonationSshLogin || session.username
    : session.username
  return {
    username: normalizeExerciseUsername(username),
    isAdmin: liveAdmin && !impersonating,
    impersonating,
  }
}
