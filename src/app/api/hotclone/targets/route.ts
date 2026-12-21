/**
 * GET /api/hotclone/targets — existing ranges owned by the effective user that may be
 * overwritten by a Hot Clone deploy. Always scoped to the effective user (even for admins),
 * honors impersonation, and excludes protected Hot Clone sources and group-shared ranges.
 */
import { NextResponse, type NextRequest } from "next/server"
import { resolveCaller } from "@/lib/hotclone/access"
import { hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { listOwnedTargetRanges } from "@/lib/hotclone/target-ranges"
import { resolveSession } from "@/lib/session/session"

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  try {
    const caller = await resolveCaller(session, request)
    return NextResponse.json(await listOwnedTargetRanges(caller))
  } catch (err) {
    return hotcloneErrorResponse("hotclone/targets", err)
  }
}
