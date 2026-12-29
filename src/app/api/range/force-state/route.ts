/**
 * @deprecated — kept as a back-compat shim that forwards to the unified
 * `POST /api/range/abort` route. The new route kills any in-flight GOAD task,
 * attempts Ludus abort (user key → root admin), and reconciles PocketBase
 * directly when Ludus's deploy goroutine has already exited without flipping
 * `rangeState`.
 *
 * Existing callers that POST to /api/range/force-state will keep working
 * unchanged. Once grep shows no in-tree callers, this file can be deleted.
 */

import { NextRequest, NextResponse } from "next/server"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { requireSession } from "@/lib/session/require-session"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin, refreshRevokedAdminCookie } from "@/lib/session/session-admin-check"
import { POST as abortPost } from "../abort/route"
import { callerCanAccessRange } from "@/lib/session/range-access"

export async function POST(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const session = gate.session
  // Buffer the body so we can inspect rangeId and hand a fresh request to the
  // unified abort route without streaming + duplex concerns.
  const rawBody = await request.text()
  let parsed: { rangeId?: unknown } = {}
  try {
    parsed = JSON.parse(rawBody) as { rangeId?: unknown }
  } catch {
    parsed = {}
  }
  const rangeId = typeof parsed?.rangeId === "string" ? parsed.rangeId.trim() : ""
  if (!rangeId) {
    return NextResponse.json({ error: "rangeId required" }, { status: 400 })
  }

  const isAdmin = await liveSessionIsAdmin(session)
  if (!isAdmin) {
    const imp = await resolveAdminImpersonationFromRequest(session, request)
    const effectiveApiKey = imp.apiKey || session.apiKey
    const accessible = await callerCanAccessRange(rangeId, effectiveApiKey)
    if (!accessible) {
      logLuxRouteAction(request, session, {
        outcome: "failure",
        detail: `rangeId=${rangeId} forbidden`,
      })
      return refreshRevokedAdminCookie(
        NextResponse.json({ error: "Range not accessible" }, { status: 403 }),
        session,
        isAdmin,
      )
    }
  }

  const forwarded = new NextRequest(new URL("/api/range/abort", request.url), {
    method: "POST",
    headers: request.headers,
    body: rawBody,
  })
  const response = await abortPost(forwarded)
  logLuxRouteAction(request, session, {
    outcome: response.ok ? "success" : "failure",
    detail: response.ok ? undefined : `HTTP ${response.status}`,
  })
  return response
}
