/**
 * POST /api/hotclone/sources/[sourceId]/actions — start, stop, recheck, rebuild, heal
 * (admin, not impersonating).
 */
import { NextResponse, type NextRequest } from "next/server"
import { requireSourceAdmin } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { runSourceAction } from "@/lib/hotclone/source-service"
import type { HotcloneSourceAction, HotcloneSourceActionRequest } from "@/lib/hotclone/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse } from "@/lib/session/require-admin"

const ACTIONS: readonly HotcloneSourceAction[] = ["start", "stop", "recheck", "rebuild", "heal"]

export async function POST(request: NextRequest, { params }: { params: Promise<{ sourceId: string }> }) {
  const gate = await requireSourceAdmin(request, { mutating: true })
  if (!gate.ok) return gate.response
  const { sourceId } = await params
  try {
    const body = (await request.json().catch(() => null)) as HotcloneSourceActionRequest | null
    const action = body?.action
    if (!action || !ACTIONS.includes(action)) {
      throw new HotcloneError("bad_request", `action must be one of ${ACTIONS.join(", ")}.`)
    }
    const result = await runSourceAction(gate.caller, sourceId, action)
    logLuxRouteAction(request, gate.admin.session, { detail: `source=${sourceId} action=${action}` })
    return finishAdminResponse(NextResponse.json(result), gate.admin)
  } catch (err) {
    logLuxRouteAction(request, gate.admin.session, {
      outcome: "failure",
      detail: `source=${sourceId} ${err instanceof HotcloneError ? err.code : "error"}`,
    })
    return hotcloneErrorResponse("hotclone/source-action", err)
  }
}
