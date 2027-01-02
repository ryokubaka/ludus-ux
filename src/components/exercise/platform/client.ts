export const JOBS_CHANGED = "lux-exercise-jobs-changed"

export function announceJobs(): void {
  window.dispatchEvent(new Event(JOBS_CHANGED))
}

export function exerciseApi(exerciseId: string, path: string): string {
  return `/api/exercise/${encodeURIComponent(exerciseId)}/${path}`
}

/** JSON request that throws the server's message. */
export async function api<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    cache: "no-store",
    ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  }).catch(() => null)
  if (!res) throw new Error("Could not reach LUX.")
  const data = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(data.error || "That did not work.")
  return data
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function formatWhen(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

/** A full load, because signing in or out swaps the root layout. */
export function reloadInto(path: string): void {
  window.location.assign(new URL(path, window.location.origin).href)
}
