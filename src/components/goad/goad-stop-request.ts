/** Id a run is known by until the server names its task. Works on plain HTTP, where randomUUID does not exist. */
export function newGoadRunRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `run-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`
}

/**
 * Ask the server to end a GOAD task. `id` is the task id, or the run's request
 * id while the task has no known id. The server then stops the task it became,
 * or keeps it from being created. An id the server cannot place is an error:
 * the task may still be running.
 */
export async function requestGoadTaskStop(input: {
  id: string
  asError: boolean
  headers: Record<string, string>
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetch(`/api/goad/tasks/${encodeURIComponent(input.id)}/stop`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", ...input.headers },
      body: JSON.stringify({ asError: input.asError }),
    })
    if (res.ok) return { ok: true }
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    return { ok: false, error: body?.error || `HTTP ${res.status}` }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Network error" }
  }
}

const RECOVER_ATTEMPTS = 60

/**
 * The connection ended before `[TASKID]`. Find the task the server made for
 * this run, so the page can follow and stop it. Null when there is none.
 */
export async function recoverGoadTaskId(input: {
  requestId: string
  headers: () => Record<string, string>
  cancelled: () => boolean
  sleep?: (ms: number) => Promise<void>
}): Promise<string | null> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let attempt = 0; attempt < RECOVER_ATTEMPTS && !input.cancelled(); attempt++) {
    try {
      const res = await fetch(`/api/goad/tasks/${encodeURIComponent(input.requestId)}`, {
        credentials: "include",
        headers: input.headers(),
        cache: "no-store",
      })
      // 202: execute is still preparing the task. Other 4xx: no task to find.
      if (res.status >= 400 && res.status < 500) return null
      if (res.status === 200) {
        const task = (await res.json()) as { id?: string }
        return task.id ?? null
      }
    } catch {
      /* offline: try again */
    }
    await sleep(2_000)
  }
  return null
}
