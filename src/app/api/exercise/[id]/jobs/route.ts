import { NextRequest, NextResponse } from "next/server"
import { cancelExerciseJob, getExerciseJob, listExerciseJobs } from "@/lib/exercise/platform/jobs"
import { exerciseRouteGate, failure, type RouteContext } from "@/lib/exercise/platform/route-gate"
import { registerExerciseJobHandlers, retryJob, startSlotJob } from "@/lib/exercise/platform/slot-jobs"
import { SLOT_JOB_ACTIONS, type SlotJobAction } from "@/lib/exercise/platform/types"
import { parseJsonBody } from "@/lib/session/require-session"

export async function GET(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "admin")
  if (!gate.ok) return gate.response
  return NextResponse.json({ jobs: listExerciseJobs(gate.caller.exercise.id) })
}

export async function POST(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "admin")
  if (!gate.ok) return gate.response
  const { exercise, actor, adminKey, audit } = gate.caller
  const body = await parseJsonBody<{ action?: unknown; slotIds?: unknown; jobId?: unknown }>(request)
  registerExerciseJobHandlers()
  try {
    const jobId = typeof body.jobId === "string" ? body.jobId : ""
    if (body.action === "cancel") {
      if (getExerciseJob(jobId)?.exerciseId !== exercise.id) return failure("Job not found.", 404)
      audit(`job ${jobId} cancel`)
      return NextResponse.json({ job: cancelExerciseJob(jobId) })
    }
    if (body.action === "retry") {
      const job = retryJob(exercise.id, jobId, actor.username, adminKey)
      audit(`job ${jobId} retry`)
      return NextResponse.json({ job }, { status: 202 })
    }
    const action = SLOT_JOB_ACTIONS.find((a): a is SlotJobAction => a === body.action)
    if (!action) return failure(`action must be one of ${SLOT_JOB_ACTIONS.join(", ")}, cancel, retry.`)
    const slotIds = Array.isArray(body.slotIds) ? body.slotIds.map(String) : []
    const job = startSlotJob(exercise.id, action, slotIds, actor.username, adminKey)
    audit(`job ${job.id} ${action} teams=${slotIds.length}`)
    return NextResponse.json({ job }, { status: 202 })
  } catch (err) {
    return failure(err, 409)
  }
}
