/**
 * Finds a GOAD run by the id its browser chose, before the server has named the
 * task. `/api/goad/execute` works for a while before it creates the task and
 * reports `[TASKID]`; a connection lost in that time would leave a task the
 * page cannot name, and so cannot stop.
 *
 * In memory: the SSH process belongs to this server process too. Entries are
 * keyed by login, so one user cannot name another user's run.
 */
export type GoadRunState =
  /** Never seen, or forgotten after a restart. */
  | { status: "unknown" }
  /** Execute is still preparing. No task yet. */
  | { status: "pending" }
  /** Execute ended, or was stopped, without creating a task. */
  | { status: "ended" }
  | { status: "task"; taskId: string }

type Entry = { state: GoadRunState; stopRequested: boolean }

const REQUEST_ID = /^run-[A-Za-z0-9-]{8,64}$/
const MAX_ENTRIES = 2_000
const runs = new Map<string, Entry>()

const key = (login: string, requestId: string) => `${login}\n${requestId}`

export function isGoadRunRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID.test(value)
}

function remember(login: string, requestId: string, entry: Entry): Entry {
  runs.set(key(login, requestId), entry)
  for (const [oldKey, old] of runs) {
    if (runs.size <= MAX_ENTRIES) break
    if (old.state.status !== "pending") runs.delete(oldKey)
  }
  return entry
}

export interface GoadRunRequest {
  /** Check in the same synchronous step that creates the task. */
  stopRequested(): boolean
  created(taskId: string): void
  /** Execute returned. Without a task, there is nothing left to stop. */
  finish(): void
}

/** Null when this id was already used, or stopped before it arrived. */
export function beginGoadRunRequest(login: string, requestId: string): GoadRunRequest | null {
  if (runs.has(key(login, requestId))) return null
  const entry = remember(login, requestId, { state: { status: "pending" }, stopRequested: false })
  return {
    stopRequested: () => entry.stopRequested,
    created: (taskId) => { entry.state = { status: "task", taskId } },
    finish: () => { if (entry.state.status === "pending") entry.state = { status: "ended" } },
  }
}

export function readGoadRunRequest(login: string, requestId: string): GoadRunState {
  return runs.get(key(login, requestId))?.state ?? { status: "unknown" }
}

/**
 * Stop a run that may not have a task yet. A pending run will not create one.
 * For a task, the caller stops it. An unknown id is remembered, so a request
 * that is still on its way is refused when it arrives.
 */
export function stopGoadRunRequest(login: string, requestId: string): GoadRunState {
  const entry = runs.get(key(login, requestId))
  if (!entry) {
    remember(login, requestId, { state: { status: "unknown" }, stopRequested: true })
    return { status: "unknown" }
  }
  entry.stopRequested = true
  return entry.state
}
