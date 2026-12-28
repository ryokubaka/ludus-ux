/**
 * POST /api/range/deploy-tag-run
 * Body: { rangeId: string, tags: string[], requestedAt?: number }
 * Records a tag-scoped deploy so Deploy History can label rows when Ludus omits `template`.
 */

import { NextRequest, NextResponse } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { resolveSession } from "@/lib/session/session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import { filterLudusDeployTags } from "@/lib/ludus/ludus-deploy-tags"
import { insertLuxDeployTagRun, updateLuxDeployTagRunLudusLogId } from "@/lib/logs/range-log-markers-store"
import { correlateLudusLogIdAfterRangeAction } from "@/lib/range/range-ludus-log-correlate"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

async function getEffective(
  request: NextRequest,
  session: {
    apiKey: string
    username: string
    isAdmin: boolean
    impersonationApiKey?: string
    impersonationUserId?: string
    impersonationLudusUserId?: string
    impersonationSshLogin?: string
  },
) {
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  return {
    effectiveApiKey: imp.apiKey || session.apiKey,
    effectiveUsername:
      imp.apiKey
        ? (imp.sshLogin || imp.ludusPrincipal || session.username).trim()
        : session.username,
    ludusUserOverride: imp.apiKey ? imp.ludusPrincipal ?? undefined : undefined,
  }
}

export async function POST(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })

  let body: { rangeId?: string; tags?: unknown; requestedAt?: unknown }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  const rangeId = typeof body.rangeId === "string" ? body.rangeId.trim() : ""
  if (!rangeId) return NextResponse.json({ error: "rangeId required" }, { status: 400 })
  const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, rangeId, true)
  if (exerciseDenied) return exerciseDenied

  const rawTags = Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : []
  const tags = filterLudusDeployTags(rawTags)
  if (tags.length === 0) {
    return NextResponse.json({ error: "tags must be a non-empty array of known deploy tags" }, { status: 400 })
  }

  const requestedAt =
    typeof body.requestedAt === "number" && Number.isFinite(body.requestedAt)
      ? Math.floor(body.requestedAt)
      : Date.now()

  const { effectiveApiKey, effectiveUsername, ludusUserOverride } = await getEffective(request, session)

  const tagsCsv = tags.join(",")
  const runId = insertLuxDeployTagRun({
    rangeId,
    username: effectiveUsername,
    tagsCsv,
    requestedAt,
  })

  void (async () => {
    const ludusLogId = await correlateLudusLogIdAfterRangeAction({
      rangeId,
      apiKey: effectiveApiKey,
      userOverride: ludusUserOverride,
      requestedAtMs: requestedAt,
    })
    if (ludusLogId) updateLuxDeployTagRunLudusLogId(runId, ludusLogId)
  })()

  logLuxRouteAction(request, session, { detail: `rangeId=${rangeId} tags=${tagsCsv}` })
  return NextResponse.json({ id: runId, tags, requestedAt })
}
