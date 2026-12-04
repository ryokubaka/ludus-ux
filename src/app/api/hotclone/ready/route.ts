/**
 * GET /api/hotclone/ready
 *
 * Fast catalog of every ready Hot Clone source the caller can deploy from,
 * including VM summaries and VLANs from SQLite (no per-source SSH probes).
 */
import { NextResponse, type NextRequest } from "next/server"
import { resolveCaller } from "@/lib/hotclone/access"
import { hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { getReadyCatalog } from "@/lib/hotclone/source-service"
import { resolveSession } from "@/lib/session/session"

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  try {
    const caller = await resolveCaller(session, request)
    return NextResponse.json(await getReadyCatalog(caller))
  } catch (err) {
    return hotcloneErrorResponse("hotclone/ready", err)
  }
}
