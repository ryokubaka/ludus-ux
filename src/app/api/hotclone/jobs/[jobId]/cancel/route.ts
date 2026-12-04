/**
 * POST /api/hotclone/jobs/[jobId]/cancel — sets `cancel_requested`. A queued job becomes
 * `cancelled` at once; a running job rolls back at its next step boundary.
 */
import { NextResponse, type NextRequest } from "next/server"
import { callerCanSeeJob, resolveCaller } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { cancelJob } from "@/lib/hotclone/job-runner"
import { getJob } from "@/lib/hotclone/store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { resolveSession } from "@/lib/session/session"

export async function POST(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  const { jobId } = await params
  try {
    const job = getJob(jobId)
    if (!job || !callerCanSeeJob(await resolveCaller(session, request), job)) {
      throw new HotcloneError("job_not_found", "That Hot Clone job does not exist.")
    }
    const updated = cancelJob(jobId) ?? job
    logLuxRouteAction(request, session, { detail: `job=${jobId} status=${updated.status}` })
    return NextResponse.json({ job: updated })
  } catch (err) {
    return hotcloneErrorResponse("hotclone/job-cancel", err)
  }
}
