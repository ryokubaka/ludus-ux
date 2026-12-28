import { withSessionCookie } from "@/lib/session/mutation-queue"

/** Who the session cookie belongs to now: a name, null when signed out, undefined when it could not be read. */
export async function fetchCurrentLogin(): Promise<string | null | undefined> {
  try {
    const res = await withSessionCookie(() =>
      fetch("/api/auth/session", { credentials: "include", cache: "no-store" }),
    )
    if (res.status === 401) return null
    if (!res.ok) return undefined
    const data = (await res.json()) as { authenticated?: boolean; username?: string }
    if (data.username) return data.username
    return data.authenticated === false ? null : undefined
  } catch {
    return undefined
  }
}

let inflight: Promise<Response> | null = null

/**
 * Shared GET /api/auth/session that coalesces the concurrent burst fired by the
 * shell components (header, sidebar, effective-scope, session providers) on page
 * load into a single network request. Each caller gets an independent Response
 * clone, so existing `.ok`/`.json()` parsing is unchanged. Only requests that are
 * still in flight are shared — once one settles, the next call fetches fresh, so
 * there is no stale caching across auth/impersonation changes.
 */
export function fetchSharedSession(): Promise<Response> {
  if (!inflight) {
    inflight = withSessionCookie(() => fetch("/api/auth/session", { credentials: "include" }))
    const settle = () => {
      inflight = null
    }
    inflight.then(settle, settle)
  }
  return inflight.then((r) => r.clone())
}
