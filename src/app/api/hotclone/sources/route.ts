/**
 * GET  /api/hotclone/sources — every source, reconciled when stale (admin).
 * POST /api/hotclone/sources — create a source (admin, not impersonating).
 */
import { NextResponse, type NextRequest } from "next/server"
import { requireSourceAdmin } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { getPluginStatus, peekPluginStatus } from "@/lib/hotclone/plugin-service"
import { createSource, reconcileGoadSource, reconcileSources, scheduleSourceReconcile } from "@/lib/hotclone/source-service"
import { getSourceByRangeId, listSources as listStoredSources } from "@/lib/hotclone/store"
import type { HotcloneSourceCreateRequest, HotcloneSourcesResponse } from "@/lib/hotclone/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse } from "@/lib/session/require-admin"

export async function GET(request: NextRequest) {
  const gate = await requireSourceAdmin(request, { mutating: false })
  if (!gate.ok) return gate.response
  try {
    const rangeIdParam = request.nextUrl.searchParams.get("rangeId")?.trim() || ""
    const reconcile = request.nextUrl.searchParams.get("reconcile") === "1"
    const refresh = request.nextUrl.searchParams.get("refresh") === "1"
    let sources
    if (rangeIdParam) {
      let source = getSourceByRangeId(rangeIdParam)
      if (source && reconcile && source.kind === "goad") {
        source = (await reconcileGoadSource(source.id, gate.caller.apiKey)) ?? source
      }
      sources = source ? [source] : []
    } else {
      if (refresh) await reconcileSources(gate.caller.apiKey, { force: true })
      else scheduleSourceReconcile(gate.caller.apiKey)
      sources = listStoredSources()
    }
    const peeked = peekPluginStatus()
    const pluginReady = peeked?.ready === true
    // Never hold the source list on host SSH. Refresh plugin status in the
    // background; the page fetches `/api/hotclone/plugin` while pluginReady is false.
    void getPluginStatus().catch(() => undefined)
    const body: HotcloneSourcesResponse = { sources, pluginReady }
    return finishAdminResponse(NextResponse.json(body), gate.admin)
  } catch (err) {
    return hotcloneErrorResponse("hotclone/sources", err)
  }
}

export async function POST(request: NextRequest) {
  const gate = await requireSourceAdmin(request, { mutating: true })
  if (!gate.ok) return gate.response
  const session = gate.admin.session
  try {
    const body = (await request.json().catch(() => null)) as HotcloneSourceCreateRequest | null
    if (!body || typeof body !== "object" || (body.kind !== "blueprint" && body.kind !== "goad")) {
      throw new HotcloneError("bad_request", "kind must be blueprint or goad.")
    }
    const created = await createSource(gate.caller, body)
    logLuxRouteAction(request, session, {
      detail: `source=${created.source.id} kind=${created.source.kind} range=${created.source.rangeId}`,
    })
    return finishAdminResponse(NextResponse.json(created, { status: 201 }), gate.admin)
  } catch (err) {
    logLuxRouteAction(request, session, {
      outcome: "failure",
      detail: err instanceof HotcloneError ? err.code : "error",
    })
    return hotcloneErrorResponse("hotclone/sources", err)
  }
}
