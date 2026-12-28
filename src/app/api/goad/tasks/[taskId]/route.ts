import { NextRequest, NextResponse } from "next/server"
import { getTask, updateTaskPhase, setTaskHasNetworkRules } from "@/lib/goad/goad-task-store"
import { assertGoadTaskAccess, toGoadTaskDetail } from "@/lib/goad/goad-task-api"
import { isGoadRunRequestId, readGoadRunRequest } from "@/lib/goad/goad-run-requests"
import { resolveSession } from "@/lib/session/session"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"


/** `taskId` may be the `requestId` sent to /api/goad/execute. 202 while that run has no task yet. */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ taskId: string }> }
) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  let { taskId } = await params
  if (isGoadRunRequestId(taskId)) {
    const run = readGoadRunRequest(session.username, taskId)
    if (run.status === "pending") return NextResponse.json({ pending: true }, { status: 202 })
    if (run.status !== "task") return NextResponse.json({ error: "Task not found" }, { status: 404 })
    taskId = run.taskId
  }
  const task = getTask(taskId)
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 })
  }

  const denied = await assertGoadTaskAccess(session, request, task)
  if (denied) return denied

  return NextResponse.json(toGoadTaskDetail(task))
}

/** PATCH /api/goad/tasks/[taskId] — update deploy-queue phase metadata */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ taskId: string }> }
) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const { taskId } = await params
  const task = getTask(taskId)
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 })
  }

  const denied = await assertGoadTaskAccess(session, request, task)
  if (denied) return denied

  const body = (await request.json().catch(() => ({}))) as {
    phase?: "network-deploy" | null
    hasNetworkRules?: boolean
  }

  if ("phase" in body) updateTaskPhase(taskId, body.phase ?? null)
  if ("hasNetworkRules" in body) setTaskHasNetworkRules(taskId, body.hasNetworkRules ?? false)

  logLuxRouteAction(request, session, { detail: `taskId=${taskId}` })
  return NextResponse.json({ ok: true })
}
