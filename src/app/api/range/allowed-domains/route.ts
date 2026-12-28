/**
 * GET /api/range/allowed-domains?rangeId=xxx
 *
 * Returns the current allowed domains/IPs for a range by querying the Ludus
 * API.  Tries multiple strategies to work around the known Ludus/PocketBase
 * sync bug where `GET /range` sometimes returns an empty `allowedDomains`
 * even though iptables rules are active:
 *
 *   1. Standard API (port 8080) with the user's API key
 *   2. Admin API (port 8081) with the ROOT API key
 *
 * The testing page uses this endpoint instead of relying solely on the
 * `allowedDomains` field from `GET /range`, which is unreliable.
 */

import { NextRequest, NextResponse } from "next/server"
import { resolveSession } from "@/lib/session/session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin, refreshRevokedAdminCookie } from "@/lib/session/session-admin-check"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { getSettings } from "@/lib/settings/settings-store"
import { extractArray } from "@/lib/core/utils"
import type { RangeAccessEntry } from "@/lib/core/types"
import { logInfo, logWarn } from "@/lib/logs/log-safe"


interface RangeData {
  rangeID?: string
  RangeID?: string
  allowedDomains?: string[]
  allowedIPs?: string[]
  testingEnabled?: boolean
  [key: string]: unknown
}

async function getEffective(
  request: NextRequest,
  session: Parameters<typeof resolveAdminImpersonationFromRequest>[0] & { apiKey: string },
) {
  const { apiKey: impersonateApiKey } = await resolveAdminImpersonationFromRequest(session, request)
  return { effectiveApiKey: impersonateApiKey || session.apiKey }
}

/** Extract the rangeID field from a Ludus /range response if present. */
function extractRangeId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null
  const obj = Array.isArray(data) ? data[0] : data
  if (!obj || typeof obj !== "object") return null
  const d = obj as Record<string, unknown>
  const inner = (d.result && typeof d.result === "object" ? d.result : d) as Record<string, unknown>
  const id = inner.rangeID ?? inner.RangeID
  return typeof id === "string" && id.trim() ? id.trim() : null
}

async function isRangeInAccessibleList(rangeId: string, apiKey: string): Promise<boolean> {
  const accRes = await ludusRequest<unknown>("/ranges/accessible", { apiKey })
  if (accRes.error || accRes.status < 200 || accRes.status >= 300 || accRes.data == null) {
    return false
  }
  const entries = extractArray<RangeAccessEntry>(accRes.data)
  return entries.some((e) => (e?.rangeID ?? "").trim() === rangeId)
}

/**
 * Extract all allowed entries from a Ludus range response.
 *
 * Ludus stores two separate fields in PocketBase:
 *   • allowedDomains — entries added via POST /testing/allow { domains: [...] }
 *                      Format: "example.com (1.2.3.4)" or bare "example.com"
 *   • allowedIPs     — entries added via POST /testing/allow { ips: [...] }
 *                      Format: bare IP string e.g. "8.8.8.8"
 *
 * We merge both so the UI shows every rule regardless of how it was added.
 * IPs that already appear embedded in an allowedDomains entry (e.g.
 * "example.com (8.8.8.8)") are deduplicated so they don't show twice.
 */
function extractAllowedDomains(data: unknown): string[] {
  if (!data || typeof data !== "object") return []
  // Handle both single object and array responses
  const obj = Array.isArray(data) ? data[0] : data
  if (!obj || typeof obj !== "object") return []
  const d = obj as Record<string, unknown>

  const domains: string[] = Array.isArray(d.allowedDomains) ? (d.allowedDomains as string[]) : []
  const ips: string[]     = Array.isArray(d.allowedIPs)     ? (d.allowedIPs     as string[]) : []

  if (ips.length === 0) return domains

  // Build the set of IPs already referenced inside domain entries
  // e.g. "example.com (1.2.3.4)" → "1.2.3.4"
  const embeddedIPs = new Set<string>()
  for (const entry of domains) {
    const m = entry.match(/\((\d+\.\d+\.\d+\.\d+)\)/)
    if (m) embeddedIPs.add(m[1])
  }

  // Append IPs not already represented in the domains list
  const extraIPs = ips.filter((ip) => !embeddedIPs.has(ip))
  return [...domains, ...extraIPs]
}

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const rangeId = request.nextUrl.searchParams.get("rangeId")?.trim() || ""
  if (!rangeId) {
    return NextResponse.json({ error: "rangeId required" }, { status: 400 })
  }
  const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, rangeId, false)
  if (exerciseDenied) return exerciseDenied

  const isAdmin = await liveSessionIsAdmin(session)
  const { effectiveApiKey } = await getEffective(request, session)
  const settings = getSettings()
  const rangePath = `/range?rangeID=${encodeURIComponent(rangeId)}`

  // Strategy 1: Standard API with the user's API key
  let domains: string[] = []
  let callerVerifiedRangeAccess = isAdmin
  try {
    const result = await ludusRequest<RangeData>(rangePath, {
      apiKey: effectiveApiKey,
    })
    if (!result.error && result.status >= 200 && result.status < 300 && result.data != null) {
      const returnedId = extractRangeId(result.data)
      if (!isAdmin) {
        if (returnedId) {
          callerVerifiedRangeAccess = returnedId === rangeId
        } else {
          callerVerifiedRangeAccess = await isRangeInAccessibleList(rangeId, effectiveApiKey)
        }
      }
      if (callerVerifiedRangeAccess) {
        domains = extractAllowedDomains(result.data)
      }
    }
  } catch (err) {
    logWarn(`[allowed-domains] standard API failed for ${rangeId}: ${(err as Error).message}`)
  }

  if (!callerVerifiedRangeAccess) {
    return refreshRevokedAdminCookie(
      NextResponse.json({ error: "Range not accessible" }, { status: 403 }),
      session,
      isAdmin,
    )
  }

  // Strategy 2: Admin API with ROOT API key (only after caller access to rangeId is verified)
  if (domains.length === 0 && settings.rootApiKey && settings.ludusAdminUrl) {
    try {
      const result = await ludusRequest<RangeData>(rangePath, {
        apiKey: settings.rootApiKey,
        useAdminEndpoint: true,
      })
      const adminDomains = extractAllowedDomains(result.data)
      if (adminDomains.length > 0) {
        domains = adminDomains
        logInfo(`[allowed-domains] standard API returned empty, admin API found ${domains.length} entries for ${rangeId}`)
      }
    } catch (err) {
      logWarn(`[allowed-domains] admin API failed for ${rangeId}: ${(err as Error).message}`)
    }
  }

  return refreshRevokedAdminCookie(NextResponse.json({ allowedDomains: domains }), session, isAdmin)
}
