/**
 * Server-side registry mapping taskId → SSH cleanup function for active streams.
 *
 * Storing this here (module-level singleton in the Next.js server process) lets
 * the /api/goad/tasks/[taskId]/stop endpoint kill an in-flight ansible process
 * even when the original SSE client has already disconnected (e.g. after the
 * user signs out and back in, then resumes the task and clicks "Stop Command").
 */
import { logWarn } from "@/lib/logs/log-safe"

const registry = new Map<string, () => void>()
/** Tasks stopped before their SSH command had a cleanup to call. */
const stopRequested = new Set<string>()

export function registerCleanup(taskId: string, fn: () => void): void {
  registry.set(taskId, fn)
  if (stopRequested.delete(taskId)) invokeCleanup(taskId)
}

export function deregisterCleanup(taskId: string): void {
  registry.delete(taskId)
  stopRequested.delete(taskId)
}

/** Calls the cleanup function for a task and removes it from the registry.
 *  Returns true if a cleanup was found and called, false otherwise.
 *  `waitForRegistration` remembers the stop for a task that is still preparing
 *  its SSH command, and runs the cleanup as soon as it is registered. */
export function invokeCleanup(taskId: string, options?: { waitForRegistration?: boolean }): boolean {
  const fn = registry.get(taskId)
  if (!fn) {
    if (options?.waitForRegistration) stopRequested.add(taskId)
    return false
  }
  registry.delete(taskId)
  try { fn() } catch (err) {
    logWarn(`[task-cleanup] cleanup for task ${taskId} threw: ${(err as Error).message}`)
  }
  return true
}
