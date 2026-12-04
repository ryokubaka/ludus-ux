import type { GoadTaskForCorrelation } from "@/lib/goad/goad-deploy-history-correlation"

function tasksFromBody(body: unknown): GoadTaskForCorrelation[] {
  const tasks = (body as { tasks?: GoadTaskForCorrelation[] } | null)?.tasks
  return Array.isArray(tasks) ? tasks : []
}

/**
 * Tasks for one GOAD workspace. The caller's own list is merged with
 * `?instanceId=`, which also returns a Hot Clone install owned by the
 * hotclone user when this session may read that workspace.
 */
export async function fetchGoadTasksForInstance(
  instanceId: string,
  headers?: Record<string, string>,
): Promise<GoadTaskForCorrelation[]> {
  const id = instanceId.trim()
  const [ownRes, instanceRes] = await Promise.all([
    fetch("/api/goad/tasks", { credentials: "include", headers }),
    fetch(`/api/goad/tasks?instanceId=${encodeURIComponent(id)}`, { credentials: "include", headers }),
  ])
  const own = ownRes.ok ? tasksFromBody(await ownRes.json()) : []
  const scoped = instanceRes.ok ? tasksFromBody(await instanceRes.json()) : []
  const byId = new Map<string, GoadTaskForCorrelation>()
  for (const task of [...own, ...scoped]) {
    if (!task?.id) continue
    const matches = task.instanceId === id || (typeof task.command === "string" && task.command.includes(id))
    if (matches) byId.set(task.id, task)
  }
  return [...byId.values()]
}

/** One task by id. Null when it does not exist yet or this session cannot read it. */
export async function fetchGoadTaskSummary(
  taskId: string,
  headers?: Record<string, string>,
): Promise<GoadTaskForCorrelation | null> {
  const res = await fetch(`/api/goad/tasks/${encodeURIComponent(taskId)}`, {
    credentials: "include",
    headers,
  })
  if (!res.ok) return null
  const task = (await res.json()) as Partial<GoadTaskForCorrelation> | null
  if (!task?.id || typeof task.command !== "string" || typeof task.startedAt !== "number" || !task.status) {
    return null
  }
  return {
    id: task.id,
    command: task.command,
    instanceId: task.instanceId,
    status: task.status,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    exitCode: task.exitCode,
    lineCount: task.lineCount ?? 0,
    phase: task.phase ?? null,
    hasNetworkRules: task.hasNetworkRules,
  }
}

/** Fetch stored GOAD task log lines (GET /api/goad/tasks/:id — owner/admin ACL). */
export async function fetchGoadTaskLogLines(
  taskId: string,
  headers?: Record<string, string>,
): Promise<string[]> {
  const res = await fetch(`/api/goad/tasks/${encodeURIComponent(taskId)}`, {
    credentials: "include",
    headers,
  })
  if (!res.ok) return []
  const task = (await res.json()) as { lines?: string[] }
  return Array.isArray(task.lines) ? task.lines : []
}
