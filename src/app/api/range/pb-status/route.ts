/**
 * /api/range/pb-status
 *
 * PocketBase-backed range status endpoint.  Queries PocketBase directly for
 * testingEnabled, rangeState, allowedDomains, etc. rather than going through
 * the Ludus REST API.  This avoids any caching layers in Ludus and gives a
 * near-instant, authoritative view of the range's persisted state.
 *
 * GET ?rangeId=xxx  → single RangeObject for that range
 * GET               → RangeObject[] for all ranges owned by the effective user
 *
 * Falls back to the Ludus API when PocketBase is unavailable (e.g. root API
 * key not configured).
 */

import { NextRequest, NextResponse } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { resolveSession } from "@/lib/session/session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import {
  enrichRangesWithPbRecords,
  fetchPbRangeStatus,
  fetchPbRangeStatuses,
  fetchPbUserRanges,
} from "@/lib/core/pocketbase-client"
import type { RangeAccessEntry, RangeObject } from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { fetchLudusRangeSafely } from "@/lib/ludus/ludus-range-fetch"


/** Normalize Ludus GET /range body (single object, array, or { result }). */
function ludusRangeListFromResponse(data: unknown): RangeObject[] {
  if (data == null) return []
  if (Array.isArray(data)) return data as RangeObject[]
  if (typeof data === "object" && data !== null && "result" in data) {
    const inner = (data as { result?: unknown }).result
    if (Array.isArray(inner)) return inner as RangeObject[]
    if (inner && typeof inner === "object") return [inner as RangeObject]
  }
  // Single range object
  if (typeof data === "object" && data !== null && "rangeID" in (data as object)) {
    return [data as RangeObject]
  }
  return []
}

async function getEffectiveKeys(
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
  const impersonateApiKey = imp.apiKey
  return {
    effectiveApiKey: impersonateApiKey || session.apiKey,
    /** PocketBase `ranges.userID` — Ludus alphanumeric id. */
    effectiveUserId:
      impersonateApiKey
        ? (imp.ludusUserId || imp.ludusPrincipal || session.username).trim()
        : session.username,
  }
}

/**
 * Range ids the effective API key may see, including group shares.
 * Null means the access check itself failed — callers must not fall back to
 * root-token PocketBase rows.
 */
async function accessibleRangeIds(apiKey: string): Promise<Set<string> | null> {
  const result = await ludusRequest<unknown>("/ranges/accessible", { apiKey })
  if (result.error || result.data == null) return null
  const ids = new Set<string>()
  for (const entry of extractArray<RangeAccessEntry>(result.data)) {
    const id = entry.rangeID?.trim()
    if (id) ids.add(id)
  }
  return ids
}

function rangeAccessDenied() {
  return NextResponse.json(
    { error: "Could not verify range access" },
    { status: 503, headers: { "X-LUX-Range-State-Source": "unknown" } },
  )
}

const BULK_FALLBACK_DEADLINE_MS = 12_000
const BULK_PER_RANGE_TIMEOUT_MS = 5_000

async function filterAllowedExerciseRangeIds(
  session: NonNullable<Awaited<ReturnType<typeof resolveSession>>>,
  request: NextRequest,
  ids: readonly string[],
): Promise<string[]> {
  const allowed: string[] = []
  for (const id of ids) {
    const denied = await denyExerciseRangeIfNeeded(session, request, id, false)
    if (!denied) allowed.push(id)
  }
  return allowed
}

// ── GET ──────────────────────────────────────────────────────────────────────

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })

  const rangeId = request.nextUrl.searchParams.get("rangeId")
  if (rangeId) {
    const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, rangeId, false)
    if (exerciseDenied) return exerciseDenied
  }
  const { effectiveApiKey, effectiveUserId } = await getEffectiveKeys(request, session)
  const allowedIds = await accessibleRangeIds(effectiveApiKey)
  if (!allowedIds) return rangeAccessDenied()

  // ── Bulk status for selector dots ───────────────────────────────────────────
  // One PB query for every visible range instead of one request per range.
  const rangeIdsParam = request.nextUrl.searchParams.get("rangeIds")
  if (rangeIdsParam !== null) {
    const candidateIds = [...new Set(
      rangeIdsParam.split(",").map((id) => id.trim()).filter((id) => allowedIds.has(id)),
    )].slice(0, 200)
    const ids = await filterAllowedExerciseRangeIds(session, request, candidateIds)
    if (ids.length === 0) {
      return NextResponse.json(
        { ranges: {}, sources: {} },
        { headers: { "X-LUX-Range-State-Source": "pocketbase" } },
      )
    }

    const pbById = await fetchPbRangeStatuses(ids)
    const missing = ids.filter((id) => !pbById[id])
    const ludusById = new Map<string, RangeObject>()
    if (missing.length > 0) {
      // Ludus v2 `GET /range` without `rangeID` only returns the user's default
      // range, so also query `GET /range?rangeID=<id>` for any remaining ranges
      // (additional user ranges and group-shared ranges) when PocketBase is
      // unavailable or missing a row, bounded by an overall deadline.
      const deadlineAt = Date.now() + BULK_FALLBACK_DEADLINE_MS
      const result = await fetchLudusRangeSafely("/range", {
        apiKey: effectiveApiKey,
        timeout: BULK_PER_RANGE_TIMEOUT_MS,
      })
      if (!result.error) {
        for (const range of ludusRangeListFromResponse(result.data)) {
          if (range.rangeID) ludusById.set(range.rangeID, range)
        }
      }
      const stillMissing = missing.filter((id) => !ludusById.has(id))
      const CONCURRENCY = 8
      for (let i = 0; i < stillMissing.length; i += CONCURRENCY) {
        const remainingMs = deadlineAt - Date.now()
        if (remainingMs <= 250) break
        const batch = stillMissing.slice(i, i + CONCURRENCY)
        const perCallTimeout = Math.min(BULK_PER_RANGE_TIMEOUT_MS, remainingMs)
        await Promise.all(
          batch.map(async (id) => {
            const perRange = await fetchLudusRangeSafely(
              `/range?rangeID=${encodeURIComponent(id)}`,
              { apiKey: effectiveApiKey, timeout: perCallTimeout },
            ).catch(() => null)
            if (perRange && !perRange.error) {
              for (const range of ludusRangeListFromResponse(perRange.data)) {
                if (range.rangeID && range.rangeID.toLowerCase() === id.toLowerCase()) {
                  ludusById.set(id, range)
                }
              }
            }
          }),
        )
      }
    }

    const ranges: Record<string, RangeObject | null> = {}
    const sources: Record<string, "pocketbase" | "ludus" | "unknown"> = {}
    for (const id of ids) {
      const pb = pbById[id]
      if (pb) {
        ranges[id] = pb
        sources[id] = "pocketbase"
        continue
      }
      const ludus = ludusById.get(id)
      if (ludus) {
        ranges[id] = ludus
        sources[id] = "ludus"
        continue
      }
      ranges[id] = null
      sources[id] = "unknown"
    }

    const sourceHeader = Object.values(sources).includes("pocketbase")
      ? "pocketbase"
      : Object.values(sources).includes("ludus")
        ? "ludus"
        : "unknown"
    return NextResponse.json(
      { ranges, sources },
      { headers: { "X-LUX-Range-State-Source": sourceHeader } },
    )
  }

  // ── Single range ────────────────────────────────────────────────────────────
  if (rangeId) {
    if (!allowedIds.has(rangeId)) {
      return NextResponse.json(
        { error: "Range not found" },
        { status: 404, headers: { "X-LUX-Range-State-Source": "unknown" } },
      )
    }
    const pbStatus = await fetchPbRangeStatus(rangeId)
    if (pbStatus) {
      return NextResponse.json(pbStatus, {
        headers: { "X-LUX-Range-State-Source": "pocketbase" },
      })
    }

    // Fallback: query Ludus API (covers case where root API key is not configured)
    const result = await fetchLudusRangeSafely(`/range?rangeID=${encodeURIComponent(rangeId)}`, {
      apiKey: effectiveApiKey,
    })
    if (result.error) {
      return NextResponse.json(
        { error: result.error },
        { status: result.status || 500, headers: { "X-LUX-Range-State-Source": "ludus" } },
      )
    }
    const normalizedList = ludusRangeListFromResponse(result.data)
    const matched =
      normalizedList.find((r) => r.rangeID?.toLowerCase() === rangeId.toLowerCase()) ??
      (normalizedList.length === 1 && !normalizedList[0]?.rangeID ? normalizedList[0] : null)
    if (!matched) {
      return NextResponse.json(
        { error: "Range not found" },
        { status: 404, headers: { "X-LUX-Range-State-Source": "ludus" } },
      )
    }
    return NextResponse.json(matched, {
      headers: { "X-LUX-Range-State-Source": "ludus" },
    })
  }

  // ── All user ranges ─────────────────────────────────────────────────────────
  const pbRawRanges = (await fetchPbUserRanges(effectiveUserId)).filter(
    (range) => range.rangeID && allowedIds.has(range.rangeID),
  )
  const pbAllowedIds = new Set(
    await filterAllowedExerciseRangeIds(
      session,
      request,
      pbRawRanges.map((r) => r.rangeID!).filter(Boolean),
    ),
  )
  const pbRanges = pbRawRanges.filter((r) => r.rangeID && pbAllowedIds.has(r.rangeID))
  if (pbRanges.length > 0) {
    return NextResponse.json(pbRanges, {
      headers: { "X-LUX-Range-State-Source": "pocketbase" },
    })
  }

  // PB list-by-user failed (400 on sort/filter, wrong schema, etc.) or returned no rows.
  // Ludus v2: GET /range returns this user's ranges. Merge each row with PocketBase
  // by rangeID so testingEnabled / rangeState still come from PB (source of truth).
  const result = await fetchLudusRangeSafely("/range", { apiKey: effectiveApiKey })
  if (result.error) {
    return NextResponse.json(
      { error: result.error },
      { status: result.status || 500, headers: { "X-LUX-Range-State-Source": "ludus" } },
    )
  }

  const ludusRangesRaw = ludusRangeListFromResponse(result.data).filter(
    (r) => !r.rangeID || allowedIds.has(r.rangeID),
  )
  const ludusAllowedIds = new Set(
    await filterAllowedExerciseRangeIds(
      session,
      request,
      ludusRangesRaw.map((r) => r.rangeID).filter((id): id is string => Boolean(id)),
    ),
  )
  const ludusRanges = ludusRangesRaw.filter((r) => !r.rangeID || ludusAllowedIds.has(r.rangeID))
  const enriched = await enrichRangesWithPbRecords(ludusRanges)
  return NextResponse.json(enriched, {
    headers: { "X-LUX-Range-State-Source": "ludus" },
  })
}
