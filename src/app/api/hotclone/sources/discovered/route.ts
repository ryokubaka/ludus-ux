/**
 * GET  /api/hotclone/sources/discovered — source ranges on the Ludus server that this LUX does not list (admin).
 * POST /api/hotclone/sources/discovered — add one of them (admin, not impersonating).
 */
import { NextResponse, type NextRequest } from "next/server"
import { requireSourceAdmin } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { addDiscoveredSource, listDiscoveredSources } from "@/lib/hotclone/source-discovery"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse } from "@/lib/session/require-admin"

export async function GET(request: NextRequest) {
  const gate = await requireSourceAdmin(request, { mutating: false })
  if (!gate.ok) return gate.response
  try {
    return finishAdminResponse(NextResponse.json(await listDiscoveredSources(gate.caller)), gate.admin)
  } catch (err) {
    return hotcloneErrorResponse("hotclone/sources/discovered", err)
  }
}

export async function POST(request: NextRequest) {
  const gate = await requireSourceAdmin(request, { mutating: true })
  if (!gate.ok) return gate.response
  const session = gate.admin.session
  try {
    const body = (await request.json().catch(() => null)) as { rangeId?: unknown } | null
    const source = await addDiscoveredSource(gate.caller, body?.rangeId)
    logLuxRouteAction(request, session, { detail: `source=${source.id} kind=${source.kind} range=${source.rangeId}` })
    return finishAdminResponse(NextResponse.json({ source }, { status: 201 }), gate.admin)
  } catch (err) {
    logLuxRouteAction(request, session, {
      outcome: "failure",
      detail: err instanceof HotcloneError ? err.code : "error",
    })
    return hotcloneErrorResponse("hotclone/sources/discovered", err)
  }
}
