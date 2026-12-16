/**
 * GET /api/hotclone/sources/preflight?kind=blueprint|goad&rangeId=...&blueprintId=...&lab=...
 * Runs full host + config + Blueprint/GOAD eligibility preflight for converting an existing range (admin).
 */
import { NextResponse, type NextRequest } from "next/server"
import { requireSourceAdmin } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { preflightSourceConversion } from "@/lib/hotclone/source-convert"
import { finishAdminResponse } from "@/lib/session/require-admin"

export async function GET(request: NextRequest) {
  const gate = await requireSourceAdmin(request, { mutating: false })
  if (!gate.ok) return gate.response
  try {
    const kind = request.nextUrl.searchParams.get("kind")
    if (kind !== "blueprint" && kind !== "goad") {
      throw new HotcloneError("bad_request", "kind must be blueprint or goad.")
    }
    const rangeId = request.nextUrl.searchParams.get("rangeId")?.trim() ?? ""
    if (!rangeId) throw new HotcloneError("bad_request", "rangeId is required.")
    const blueprintId = request.nextUrl.searchParams.get("blueprintId")?.trim() || undefined
    const lab = request.nextUrl.searchParams.get("lab")?.trim() || undefined
    const body = await preflightSourceConversion(gate.caller, { kind, rangeId, blueprintId, lab })
    return finishAdminResponse(NextResponse.json(body), gate.admin)
  } catch (err) {
    return hotcloneErrorResponse("hotclone/sources/preflight", err)
  }
}
