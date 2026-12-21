import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { impersonationHeadersFromData, IMPERSONATION_STORAGE_KEY } from "@/lib/session/impersonation-headers"
import { syncSelectedRangeCookie } from "@/lib/range/sync-selected-range-cookie"

export { IMPERSONATION_STORAGE_KEY }
/** Dispatched on `window` after impersonation enter/exit (same tab). */
export const IMPERSONATION_CHANGED_EVENT = "impersonation-changed"

/** Cross-tab notification channel and localStorage key (carries username only, never secrets). */
const SYNC_CHANNEL = "lux_impersonation_sync"
const SYNC_STORAGE_KEY = "lux_impersonation_sync_v1"

function broadcastImpersonationChange(username: string | null): void {
  const payload = { username, ts: Date.now() }
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(SYNC_CHANNEL)
      ch.postMessage(payload)
      ch.close()
    }
  } catch {
    /* ignore */
  }
  try {
    localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    /* ignore */
  }
}

/** Must match `STORAGE_KEY` in range-context.tsx */
const RANGE_STORAGE_KEY = "lux_selected_range"

const STORAGE_KEY = IMPERSONATION_STORAGE_KEY

/** In-memory impersonation state (username only — apiKey lives in the cookie). */
export interface ImpersonationData {
  username: string
}

interface ImpersonationContextValue {
  impersonation: ImpersonationData | null
  /** True while leaving impersonation (overlay until full dashboard load). */
  exitingImpersonation: boolean
  exitImpersonation: (redirectTo?: string) => void
  /** Headers to attach to API fetch calls that should run under the impersonated user. */
  impersonationHeaders: () => Record<string, string>
}

const ImpersonationContext = createContext<ImpersonationContextValue>({
  impersonation: null,
  exitingImpersonation: false,
  exitImpersonation: () => { },
  impersonationHeaders: () => ({}),
})

function readStorage(): ImpersonationData | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { username?: string }
    return parsed.username ? { username: parsed.username } : null
  } catch {
    return null
  }
}

/**
 * Start impersonating a user.
 *
 * The apiKey is POSTed to the session cookie (httpOnly, encrypted) and then
 * discarded from JS memory — it is never written to sessionStorage.
 * Only identifiers are persisted locally (never apiKey).
 * Cookie stores ludusPrincipal (User.name), ludusUserId, sshLogin via POST body.
 */
export async function saveImpersonation(data: {
  apiKey: string
  ludusPrincipal: string
  ludusUserId: string
  sshLogin: string
}): Promise<void> {
  sessionStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ username: data.ludusPrincipal }),
  )
  const res = await fetch("/api/auth/impersonate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ludusPrincipal: data.ludusPrincipal,
      ludusUserId: data.ludusUserId,
      sshLogin: data.sshLogin,
      apiKey: data.apiKey,
    }),
  })
  if (!res.ok) {
    sessionStorage.removeItem(STORAGE_KEY)
    const err = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(err.error || "Failed to start impersonation")
  }
  // Drop prior selected range so sidebar picks a valid range for the new scope.
  sessionStorage.removeItem(RANGE_STORAGE_KEY)
  syncSelectedRangeCookie(null)
  window.dispatchEvent(new Event(IMPERSONATION_CHANGED_EVENT))
  broadcastImpersonationChange(data.ludusPrincipal)
}

/**
 * Switch an admin session to the dedicated hotclone user. The API key stays
 * in the session cookie. Used when a Hot Clone source install starts, so the
 * GOAD page and its logs are scoped to that user.
 */
export async function impersonateHotcloneOperator(): Promise<{ username: string }> {
  const res = await fetch("/api/auth/impersonate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ asHotclone: true }),
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string; username?: string }
  if (!res.ok) {
    throw new Error(data.error || "Could not impersonate the hotclone user")
  }
  const username = data.username?.trim() || "hotclone"
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ username }))
  sessionStorage.removeItem(RANGE_STORAGE_KEY)
  syncSelectedRangeCookie(null)
  window.dispatchEvent(new Event(IMPERSONATION_CHANGED_EVENT))
  broadcastImpersonationChange(username)
  return { username }
}

export function ImpersonationProvider({ children }: { children: React.ReactNode }) {
  const [impersonation, setImpersonation] = useState<ImpersonationData | null>(null)
  const [exitingImpersonation, setExitingImpersonation] = useState(false)
  const exitingRef = useRef(false)
  const queryClient = useQueryClient()

  useEffect(() => {
    const applyNextIdentity = (next: ImpersonationData | null, opts?: { clearIfChanged?: boolean }) => {
      if (exitingRef.current) return
      const current = readStorage()
      const currentUser = current?.username ?? null
      const nextUser = next?.username ?? null
      if (nextUser) {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ username: nextUser }))
      } else {
        sessionStorage.removeItem(STORAGE_KEY)
      }
      if (currentUser !== nextUser) {
        sessionStorage.removeItem(RANGE_STORAGE_KEY)
        syncSelectedRangeCookie(null)
      }
      setImpersonation(next)
      if (opts?.clearIfChanged !== false && currentUser !== nextUser) {
        queryClient.clear()
      }
    }

    const syncFromCookie = () => {
      if (exitingRef.current) return
      fetch("/api/auth/impersonate")
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { impersonating: boolean; username: string | null } | null) => {
          if (!data || exitingRef.current) return
          const next = data.impersonating && data.username ? { username: data.username } : null
          applyNextIdentity(next)
        })
        .catch(() => {})
    }

    // Immediately apply sessionStorage state (for instant UI)
    const stored = readStorage()
    setImpersonation(stored)

    // Sync sessionStorage against the session cookie. The cookie is authoritative.
    syncFromCookie()

    // Re-read when the same-tab code dispatches our custom event after writing
    // to sessionStorage.
    const handleChanged = () => {
      if (exitingRef.current) return
      const next = readStorage()
      setImpersonation(next)
      queryClient.clear()
    }
    window.addEventListener(IMPERSONATION_CHANGED_EVENT, handleChanged)

    // Cross-tab sync via localStorage storage event (only fires in OTHER tabs).
    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        applyNextIdentity(e.newValue ? (JSON.parse(e.newValue) as ImpersonationData) : null)
        return
      }
      if (e.key === SYNC_STORAGE_KEY && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue) as { username?: string | null }
          applyNextIdentity(parsed.username ? { username: parsed.username } : null)
        } catch {
          syncFromCookie()
        }
      }
    }
    window.addEventListener("storage", handleStorage)

    // Cross-tab sync via BroadcastChannel (immediate even if same username toggled).
    let channel: BroadcastChannel | null = null
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(SYNC_CHANNEL)
        channel.onmessage = (event: MessageEvent<{ username?: string | null }>) => {
          const username = event.data?.username
          applyNextIdentity(username ? { username } : null)
        }
      }
    } catch {
      channel = null
    }

    // Reconcile against the shared session cookie when switching back to this tab.
    const handleVisibility = () => {
      if (document.visibilityState === "visible") syncFromCookie()
    }
    document.addEventListener("visibilitychange", handleVisibility)

    return () => {
      window.removeEventListener(IMPERSONATION_CHANGED_EVENT, handleChanged)
      window.removeEventListener("storage", handleStorage)
      document.removeEventListener("visibilitychange", handleVisibility)
      channel?.close()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * Leave impersonation gracefully:
   * 1. Show exit overlay (covers current page — including GOAD)
   * 2. Clear cookie + local range under the overlay
   * 3. Hard-navigate to `/` — full document load as admin
   *
   * Soft-nav + `queryClient.clear()` / `setImpersonation(null)` crashes the root
   * layout (global-error on `/`) and drops the overlay. Hard assign keeps the
   * overlay painted until the new document replaces this one.
   */
  const exitImpersonation = useCallback((redirectTo?: string) => {
    if (exitingRef.current) return
    exitingRef.current = true
    setExitingImpersonation(true)

    const target =
      typeof redirectTo === "string" && redirectTo.startsWith("/") && !redirectTo.startsWith("//")
        ? redirectTo
        : "/"

    void (async () => {
      sessionStorage.removeItem(STORAGE_KEY)
      sessionStorage.removeItem(RANGE_STORAGE_KEY)
      syncSelectedRangeCookie(null)

      try {
        await fetch("/api/auth/impersonate", { method: "DELETE" })
      } catch {
        /* still navigate */
      }
      broadcastImpersonationChange(null)

      window.location.assign(new URL(target, window.location.origin).href)
    })()
  }, [])

  const impersonationHeaders = useCallback((): Record<string, string> => {
    return impersonationHeadersFromData(impersonation)
  }, [impersonation])

  const value = useMemo(
    () => ({ impersonation, exitingImpersonation, exitImpersonation, impersonationHeaders }),
    [impersonation, exitingImpersonation, exitImpersonation, impersonationHeaders],
  )

  return (
    <ImpersonationContext.Provider value={value}>
      {children}
    </ImpersonationContext.Provider>
  )
}

export function useImpersonation() {
  return useContext(ImpersonationContext)
}
