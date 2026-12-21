/**
 * GET  /api/hotclone/plugin — pve-hotclone status on the Ludus host (admin). `?refresh=1` skips the 30 s cache.
 * POST /api/hotclone/plugin — install, update, resolve, repair, uninstall, or check (admin). Body: HotclonePluginActionRequest.
 */
import { NextRequest, NextResponse } from "next/server"
import { hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { getPluginStatus, parsePluginActionRequest, runPluginAction } from "@/lib/hotclone/plugin-service"
import type { HotclonePluginActionRequest } from "@/lib/hotclone/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"

export async function GET(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  try {
    const status = await getPluginStatus({ refresh: request.nextUrl.searchParams.get("refresh") === "1" })
    return finishAdminResponse(NextResponse.json(status), admin)
  } catch (err) {
    return hotcloneErrorResponse("hotclone plugin status", err)
  }
}

export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  let req: HotclonePluginActionRequest
  try {
    req = parsePluginActionRequest(await parseJsonBody<unknown>(request, null))
  } catch (err) {
    return hotcloneErrorResponse("hotclone plugin action", err)
  }
  try {
    const result = await runPluginAction(req, admin.session.username)
    logLuxRouteAction(request, admin.session, { detail: `hotclone plugin ${req.action}` })
    return finishAdminResponse(NextResponse.json(result), admin)
  } catch (err) {
    logLuxRouteAction(request, admin.session, { detail: `hotclone plugin ${req.action}`, outcome: "failure" })
    return hotcloneErrorResponse("hotclone plugin action", err)
  }
}
