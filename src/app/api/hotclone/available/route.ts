/**
 * GET /api/hotclone/available?kind=blueprint&blueprintId=<id>
 * GET /api/hotclone/available?kind=goad&lab=<lab>&extensions=<csv>
 *
 * What a deploy screen may offer. Always 200 for a valid query.
 */
import { NextResponse, type NextRequest } from "next/server"
import { isGoadCatalogName } from "@/lib/goad/goad-wizard-args"
import { resolveCaller } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { getAvailability } from "@/lib/hotclone/source-service"
import type { HotcloneAvailabilityQuery } from "@/lib/hotclone/types"
import { resolveSession } from "@/lib/session/session"

function parseQuery(params: URLSearchParams): HotcloneAvailabilityQuery {
  const kind = params.get("kind")
  if (kind === "blueprint") {
    const blueprintId = params.get("blueprintId")?.trim() ?? ""
    if (!blueprintId || blueprintId.length > 200) throw new HotcloneError("bad_request", "blueprintId is required.")
    return { kind, blueprintId }
  }
  if (kind === "goad") {
    const lab = params.get("lab")?.trim() ?? ""
    const extensions = (params.get("extensions") ?? "").split(",").map((e) => e.trim()).filter(Boolean)
    if (!lab || !isGoadCatalogName(lab) || extensions.some((e) => !isGoadCatalogName(e))) {
      throw new HotcloneError("bad_request", "Invalid GOAD lab or extension name.")
    }
    return { kind, lab, extensions }
  }
  throw new HotcloneError("bad_request", "kind must be blueprint or goad.")
}

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  try {
    const query = parseQuery(request.nextUrl.searchParams)
    const caller = await resolveCaller(session, request)
    return NextResponse.json(await getAvailability(caller, query))
  } catch (err) {
    return hotcloneErrorResponse("hotclone/available", err)
  }
}
