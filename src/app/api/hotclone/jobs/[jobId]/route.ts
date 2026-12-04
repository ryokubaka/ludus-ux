/**
 * GET /api/hotclone/jobs/[jobId] — one job. 404 for a missing job and for one the caller may not see.
 */
import { NextResponse, type NextRequest } from "next/server"
import { callerCanSeeJob, resolveCaller } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { getJob } from "@/lib/hotclone/store"
import { resolveSession } from "@/lib/session/session"

export async function GET(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  try {
    const { jobId } = await params
    const job = getJob(jobId)
    if (!job || !callerCanSeeJob(await resolveCaller(session, request), job)) {
      throw new HotcloneError("job_not_found", "That Hot Clone job does not exist.")
    }
    return NextResponse.json({ job })
  } catch (err) {
    return hotcloneErrorResponse("hotclone/job", err)
  }
}
