import { NextRequest, NextResponse } from "next/server"
import { listTasks, type GoadTask } from "@/lib/goad/goad-task-store"
import { canAccessGoadTask, goadTaskMatchesInstance, toPublicGoadTask } from "@/lib/goad/goad-task-api"
import { assertGoadInstanceAccess } from "@/lib/goad/goad-instance-access"
import { resolveSession } from "@/lib/session/session"
import { effectiveImpersonatedOperatorUsername } from "@/lib/admin/admin-impersonation-request"

const INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const myUsername = await effectiveImpersonatedOperatorUsername(session, request)
  const instanceId = request.nextUrl.searchParams.get("instanceId")?.trim() ?? ""
  const all = listTasks()

  // A workspace query includes tasks the caller may read for that instance.
  // A Hot Clone source install is owned by the hotclone user, so the caller's
  // own list never contains it and the instance page cannot resume the log.
  if (instanceId) {
    if (!INSTANCE_ID_RE.test(instanceId)) {
      return NextResponse.json({ error: "Invalid instance id" }, { status: 400 })
    }
    const denied = await assertGoadInstanceAccess(session, request, instanceId)
    if (denied) return denied
    const visible: GoadTask[] = []
    for (const task of all) {
      if (!goadTaskMatchesInstance(task, instanceId)) continue
      if (await canAccessGoadTask(session, request, task)) visible.push(task)
    }
    return NextResponse.json({ tasks: visible.map(toPublicGoadTask) })
  }

  // Show only the current user's tasks (always filtered — never return all tasks).
  const filtered = all.filter((t) => !t.username || t.username === myUsername)
  return NextResponse.json({ tasks: filtered.map(toPublicGoadTask) })
}
