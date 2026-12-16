/**
 * GET /api/hotclone/sources/candidates?kind=blueprint|goad&lab=...
 * Lists all users' deployed ranges with eligibility reasons for converting into a Hot Clone source (admin).
 */
import { NextResponse, type NextRequest } from "next/server"
import { requireSourceAdmin } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { listConversionCandidates } from "@/lib/hotclone/source-convert"
import { finishAdminResponse } from "@/lib/session/require-admin"

export async function GET(request: NextRequest) {
  const gate = await requireSourceAdmin(request, { mutating: false })
  if (!gate.ok) return gate.response
  try {
    const kind = request.nextUrl.searchParams.get("kind")
    if (kind !== "blueprint" && kind !== "goad") {
      throw new HotcloneError("bad_request", "kind must be blueprint or goad.")
    }
    const lab = request.nextUrl.searchParams.get("lab")?.trim() || undefined
    const body = await listConversionCandidates(gate.caller, { kind, lab })
    return finishAdminResponse(NextResponse.json(body), gate.admin)
  } catch (err) {
    return hotcloneErrorResponse("hotclone/sources/candidates", err)
  }
}
