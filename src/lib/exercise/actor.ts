import "server-only"

import type { NextRequest } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { canonicalExerciseUsername, exerciseUserIdForKey, hasExerciseMembers } from "@/lib/exercise/identity"
import { liveSessionIsAdmin, resolveLudusIsAdmin } from "@/lib/session/session-admin-check"
import type { ResolvedSession } from "@/lib/session/session"
import type { ExerciseActor } from "@/lib/exercise/types"
import { normalizeExerciseUsername } from "@/lib/exercise/types"

/** Members are keyed by Ludus `userID`, which the API key identifies. */
async function memberName(apiKey: string | null | undefined, login: string, fallback: string): Promise<string> {
  const key = (apiKey || "").trim()
  const userId = key && hasExerciseMembers() ? await exerciseUserIdForKey(key, login) : null
  return userId ?? canonicalExerciseUsername(fallback)
}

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
  if (impersonation?.apiKey) {
    const login = impersonation.sshLogin || impersonation.ludusPrincipal || session.username
    return {
      username: await memberName(impersonation.apiKey, login, impersonation.ludusUserId || login),
      isAdmin: false,
      impersonating: true,
    }
  }
  return {
    username: liveAdmin ? normalizeExerciseUsername(session.username) : await memberName(session.apiKey, session.username, session.username),
    isAdmin: liveAdmin,
    impersonating: false,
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
  if (session.impersonationApiKey) {
    const login = session.impersonationSshLogin || session.impersonationUserId || session.username
    return {
      username: await memberName(session.impersonationApiKey, login, session.impersonationLudusUserId || login),
      isAdmin: false,
      impersonating: true,
    }
  }
  return {
    username: liveAdmin ? normalizeExerciseUsername(session.username) : await memberName(session.apiKey, session.username, session.username),
    isAdmin: liveAdmin,
    impersonating: false,
  }
}
