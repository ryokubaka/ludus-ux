import { NextRequest, NextResponse } from "next/server"
import { logAndSafeError } from "@/lib/ui/safe-client-error"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { resolveSession } from "@/lib/session/session"
import { getSettings } from "@/lib/settings/settings-store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { sanitizeNetworkRulesYaml } from "@/lib/range/network-rules"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"

export const maxDuration = 120

/**
 * GET  /api/range/config?rangeID=...  — fetch current config YAML
 * PUT  /api/range/config              — upload config YAML (converts to multipart for Ludus)
 *
 * The Ludus PUT /range/config endpoint expects multipart/form-data with a "file" field,
 * so this route accepts JSON { config, rangeId?, force? } and re-packages it.
 */

function buildLudusUrl(path: string, useAdmin: boolean): string {
  const settings = getSettings()
  let baseUrl = settings.ludusUrl
  if (useAdmin) {
    baseUrl = settings.ludusAdminUrl || settings.ludusUrl.replace(/:8080\b/, ":8081")
  }
  const cleanBase = baseUrl.replace(/\/$/, "")
  const apiPath = path.startsWith("/api/v2") ? path : `/api/v2${path}`
  return `${cleanBase}${apiPath}`
}

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const rangeId = request.nextUrl.searchParams.get("rangeID")
  if (rangeId) {
    const denied = await denyExerciseRangeIfNeeded(session, request, rangeId, false)
    if (denied) return denied
  } else {
    const denied = await denyExerciseRangeIfNeeded(session, request, "", false)
    if (denied) return denied
  }
  const ludusPath = rangeId ? `/range/config?rangeID=${encodeURIComponent(rangeId)}` : "/range/config"

  const { apiKey: impersonateApiKey } = await resolveAdminImpersonationFromRequest(session, request)
  const effectiveApiKey = impersonateApiKey || session.apiKey

  try {
    const settings = getSettings()
    const res = await ludusFetch(buildLudusUrl(ludusPath, false), {
      method: "GET",
      headers: {
        "X-API-KEY": effectiveApiKey,
        "Content-Type": "application/json",
      },
      cache: "no-store",
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      return NextResponse.json({ error: data?.error || `HTTP ${res.status}` }, { status: res.status })
    }
    return NextResponse.json(data)
  } catch (err) {
    return NextResponse.json({ error: logAndSafeError("range/config", err, "Request failed") }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const body = await request.json().catch(() => null)
  if (!body?.config) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "Missing config" })
    return NextResponse.json({ error: "Missing 'config' in request body" }, { status: 400 })
  }

  const { config: rawConfig, rangeId, force } = body as { config: string; rangeId?: string; force?: boolean }
  if (rangeId) {
    const denied = await denyExerciseRangeIfNeeded(session, request, rangeId, true)
    if (denied) return denied
  }
  // Ludus schema coercions: octet ints, ports comma-string (not YAML arrays)
  const config = sanitizeNetworkRulesYaml(rawConfig)
  const ludusPath = rangeId ? `/range/config?rangeID=${encodeURIComponent(rangeId)}` : "/range/config"

  const impersonateApiKey = (await resolveAdminImpersonationFromRequest(session, request)).apiKey
  const effectiveApiKey = impersonateApiKey || session.apiKey

  const formData = new FormData()
  const blob = new Blob([config], { type: "application/x-yaml" })
  formData.append("file", blob, "range-config.yml")
  if (force) formData.append("force", "true")

  try {
    const settings = getSettings()
    const res = await ludusFetch(buildLudusUrl(ludusPath, false), {
      method: "PUT",
      headers: {
        "X-API-KEY": effectiveApiKey,
      },
      body: formData,
      cache: "no-store",
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      logLuxRouteAction(request, session, { outcome: "failure", detail: data?.error || `HTTP ${res.status}` })
      return NextResponse.json({ error: data?.error || `HTTP ${res.status}` }, { status: res.status })
    }
    logLuxRouteAction(request, session, { detail: rangeId ? `rangeID=${rangeId}` : undefined })
    return NextResponse.json(data)
  } catch (err) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "Request failed" })
    return NextResponse.json({ error: logAndSafeError("range/config", err, "Request failed") }, { status: 500 })
  }
}
