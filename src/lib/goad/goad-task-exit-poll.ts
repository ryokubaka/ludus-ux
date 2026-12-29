/**
 * Wait for a GOAD task to end by polling GET /api/goad/tasks/:id. Used when the
 * SSE connection closed before the `[EXIT]` line while the server task runs on.
 */

const MAX_WAIT_MS = 24 * 60 * 60 * 1000
/** Consecutive network or 5xx failures before giving up. */
const MAX_FAILURES = 100

export interface GoadTaskExitPollOptions {
  taskId: string
  headers?: () => Record<string, string>
  intervalMs: () => number
  /** Checked before each request. True ends the wait with null. */
  cancelled?: () => boolean
  sleep?: (ms: number) => Promise<void>
}

/** Exit code, or null when the wait was cancelled or the task cannot be read. */
export async function waitForGoadTaskExit({
  taskId,
  headers,
  intervalMs,
  cancelled,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}: GoadTaskExitPollOptions): Promise<number | null> {
  const deadline = Date.now() + MAX_WAIT_MS
  let failures = 0
  while (Date.now() < deadline && failures < MAX_FAILURES && !cancelled?.()) {
    try {
      const res = await fetch(`/api/goad/tasks/${encodeURIComponent(taskId)}`, {
        credentials: "include",
        headers: { ...headers?.() },
      })
      // Signed out, not ours, or deleted. Another request will not change that.
      if (res.status === 401 || res.status === 403 || res.status === 404) return null
      if (res.ok) {
        failures = 0
        const task = (await res.json()) as { status?: string; exitCode?: number }
        if (task.status !== "running") {
          if (typeof task.exitCode === "number") return task.exitCode
          return task.status === "success" || task.status === "completed" ? 0 : 1
        }
      } else {
        failures++
      }
    } catch {
      failures++
    }
    if (cancelled?.()) return null
    await sleep(intervalMs())
  }
  return null
}
