/**
 * POST /api/range/reconcile-pb
 * Body: { rangeId: string }
 *
 * After a follow-on Ludus deploy (e.g. `network` tag for firewall), PocketBase
 * can stay on DEPLOYING while Ludus has finished — sync PB when safe.
 */

import { NextRequest, NextResponse } from "next/server"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin, refreshRevokedAdminCookie } from "@/lib/session/session-admin-check"
import { reconcilePbAfterFollowOnLudusDeploy } from "@/lib/goad/goad-ludus-reconcile"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { callerCanAccessRange } from "@/lib/session/range-access"

export async function POST(request: NextRequest) {
  const auth = await requireSession(request)
  if (!auth.ok) return auth.response
  const { session } = auth

  const body = await parseJsonBody<{ rangeId?: string }>(request)

  const rangeId = typeof body.rangeId === "string" ? body.rangeId.trim() : ""
  if (!rangeId) return NextResponse.json({ error: "rangeId required" }, { status: 400 })
  const exerciseDenied = await denyExerciseRangeIfNeeded(auth.session, request, rangeId, true)
  if (exerciseDenied) return exerciseDenied

  const isAdmin = await liveSessionIsAdmin(session)
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  const ludusUserApiKey = imp.apiKey || session.apiKey

  if (!isAdmin) {
    const accessible = await callerCanAccessRange(rangeId, ludusUserApiKey)
    if (!accessible) {
      logLuxRouteAction(request, session, { outcome: "failure", detail: `rangeId=${rangeId} forbidden` })
      return refreshRevokedAdminCookie(
        NextResponse.json({ error: "Range not accessible" }, { status: 403 }),
        session,
        isAdmin,
      )
    }
  }

  const result = await reconcilePbAfterFollowOnLudusDeploy(rangeId, ludusUserApiKey)
  logLuxRouteAction(request, session, { detail: `rangeId=${rangeId}` })
  return refreshRevokedAdminCookie(NextResponse.json(result), session, isAdmin)
}
