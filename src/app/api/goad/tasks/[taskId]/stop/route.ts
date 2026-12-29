import { NextRequest, NextResponse } from "next/server"
import { resolveSession } from "@/lib/session/session"
import { canAccessGoadTask } from "@/lib/goad/goad-task-api"
import { abortTask, completeTask, getTask } from "@/lib/goad/goad-task-store"
import { isGoadRunRequestId, stopGoadRunRequest } from "@/lib/goad/goad-run-requests"
import { invokeCleanup } from "@/lib/core/task-cleanup-registry"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"


/**
 * POST /api/goad/tasks/[taskId]/stop
 *
 * Kills the in-flight SSH/ansible process for a task by invoking its registered
 * cleanup function (sends Ctrl+C to the PTY then closes the SSH connection).
 * Works even when the original SSE client (execute route) has disconnected.
 *
 * `taskId` may also be the `requestId` the caller sent to /api/goad/execute, for
 * a run whose task id never reached the browser. An id LUX cannot place answers
 * 404: LUX does not know that anything stopped.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ taskId: string }> }
) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const { taskId: requestedId } = await params

  let asError = false
  try {
    const body = await request.json()
    asError = body?.asError === true
  } catch {
    asError = false
  }

  // Enforce ownership: only the task owner (or an admin) may stop it.
  let taskId = requestedId
  if (isGoadRunRequestId(requestedId)) {
    const run = stopGoadRunRequest(session.username, requestedId)
    if (run.status === "unknown") {
      logLuxRouteAction(request, session, { outcome: "failure", detail: `requestId=${requestedId} unknown` })
      return NextResponse.json({ error: "LUX has no record of this run" }, { status: 404 })
    }
    if (run.status !== "task") {
      logLuxRouteAction(request, session, { detail: `requestId=${requestedId} stopped before a task was created` })
      return NextResponse.json({ success: true, killed: false })
    }
    taskId = run.taskId
  }
  const task = getTask(taskId)
  if (!task || !(await canAccessGoadTask(session, request, task))) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 })
  }

  // Send SIGINT to the remote process via the SSH PTY cleanup function
  const killed = invokeCleanup(taskId, { waitForRegistration: task.status === "running" })

  // Mark the task aborted, or failed when the range itself errored.
  // A user Stop leaves the task aborted. A range ERROR is not an abort.
  if (asError) completeTask(taskId, 1, "error")
  else abortTask(taskId)

  logLuxRouteAction(request, session, { detail: `taskId=${taskId} killed=${killed}` })
  return NextResponse.json({ success: true, killed })
}
