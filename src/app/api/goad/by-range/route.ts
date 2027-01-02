import { NextRequest, NextResponse } from "next/server"
import { resolveSession } from "@/lib/session/session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import { getInstanceIdForRange, setInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { fetchGoadInstancesForRequest } from "@/lib/goad/fetch-goad-instances-for-request"
import { getSourceByRangeId, updateSource } from "@/lib/hotclone/store"
import { getRange } from "@/lib/hotclone/ludus-range"
import { applyServerTiming } from "@/lib/lux/apply-server-timing"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import { getSettings } from "@/lib/settings/settings-store"

function persistFoundLink(rangeId: string, instanceId: string, sourceId?: string | null): void {
  try {
    setInstanceRangeLocal(instanceId, rangeId)
  } catch {
    // Best effort cache fill
  }
  if (sourceId) {
    try {
      updateSource(sourceId, { goadInstanceId: instanceId })
    } catch {
      // Best effort
    }
  }
}

/** GOAD workspaces put `10.<rangeNumber>.10` in `ip_range`. */
function ipRangeMatchesNumber(ipRange: string | undefined, rangeNumber: number | null | undefined): boolean {
  if (!ipRange || rangeNumber == null) return false
  return ipRange.split(".")[1] === String(rangeNumber)
}


/**
 * GET /api/goad/by-range?rangeId=...
 * Returns the GOAD instance id (workspace folder) linked to this Ludus range, if any.
 */
export async function GET(request: NextRequest) {
  const requestStart = performance.now()
  const authStart = performance.now()
  const session = await resolveSession(request)
  const authMs = performance.now() - authStart
  if (!session) {
    return applyServerTiming(NextResponse.json({ error: "Not authenticated" }, { status: 401 }), {
      auth: authMs,
      total: performance.now() - requestStart,
    })
  }

  const rangeId = request.nextUrl.searchParams.get("rangeId")?.trim()
  if (!rangeId) {
    return applyServerTiming(
      NextResponse.json({ error: "rangeId query parameter required" }, { status: 400 }),
      {
        auth: authMs,
        total: performance.now() - requestStart,
      },
    )
  }
  const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, rangeId, false)
  if (exerciseDenied) return exerciseDenied

  const source = getSourceByRangeId(rangeId)
  // A Hot Clone source range is admin-only. Never return its workspace ID from
  // SQLite or the source row to a non-admin caller.
  const callerIsAdmin = source ? await liveSessionIsAdmin(session) : null

  const fromSqlite = getInstanceIdForRange(rangeId)
  if (fromSqlite && (!source || callerIsAdmin)) {
    return applyServerTiming(NextResponse.json({ instanceId: fromSqlite }), {
      auth: authMs,
      cache: { dur: 0, desc: "sqlite" },
      total: performance.now() - requestStart,
    })
  }

  // A Hot Clone source range is a GOAD workspace too. Its source row keeps the
  // workspace ID, so the dashboard can offer the GOAD box before the workspace
  // has a .goad_range_id file.
  if (source?.goadInstanceId && callerIsAdmin) {
    return applyServerTiming(NextResponse.json({ instanceId: source.goadInstanceId }), {
      auth: authMs,
      cache: { dur: 0, desc: "hotclone-source" },
      total: performance.now() - requestStart,
    })
  }

  const result = await fetchGoadInstancesForRequest(request, session)
  const timing = {
    auth: authMs,
    ...(result.configured && result.timings
      ? { ssh: result.timings.sshMs, upstream: result.timings.upstreamMs }
      : {}),
    total: performance.now() - requestStart,
  }

  if (!result.configured) {
    return applyServerTiming(NextResponse.json({ instanceId: null }), timing)
  }
  if (result.error) {
    return applyServerTiming(
      NextResponse.json({ error: result.error, instanceId: null }, { status: 503 }),
      timing,
    )
  }

  const match = result.instances.find((i) => i.ludusRangeId === rangeId)
  if (match) {
    persistFoundLink(rangeId, match.instanceId, source?.id)
    return applyServerTiming(
      NextResponse.json({ instanceId: match.instanceId }),
      timing,
    )
  }

  // Fallback for a source range whose source row is missing or has no
  // workspace ID yet: match the workspace network against the range number.
  if (source?.rangeNumber != null && callerIsAdmin) {
    const byIp = result.instances.find((i) => ipRangeMatchesNumber(i.ipRange, source.rangeNumber))
    if (byIp) {
      persistFoundLink(rangeId, byIp.instanceId, source.id)
      return applyServerTiming(
        NextResponse.json({ instanceId: byIp.instanceId }),
        { ...timing, cache: { dur: 0, desc: "ip-range" } },
      )
    }
  }

  const imp = await resolveAdminImpersonationFromRequest(session, request)
  const isAdmin = callerIsAdmin ?? (await liveSessionIsAdmin(session))
  let rangeNumber: number | null = null
  const keysToTry = [imp.apiKey, session.apiKey, isAdmin ? getSettings().rootApiKey : null]
    .map((k) => k?.trim())
    .filter((k, idx, arr): k is string => !!k && arr.indexOf(k) === idx)
  for (const key of keysToTry) {
    try {
      rangeNumber = (await getRange(key, rangeId)).rangeNumber
      if (rangeNumber != null) break
    } catch {
      // Try next key
    }
  }
  const byIp = rangeNumber == null
    ? undefined
    : result.instances.find((i) => ipRangeMatchesNumber(i.ipRange, rangeNumber))
  if (byIp) {
    persistFoundLink(rangeId, byIp.instanceId, source?.id)
  }
  return applyServerTiming(
    NextResponse.json({ instanceId: byIp?.instanceId ?? null }),
    timing,
  )
}
