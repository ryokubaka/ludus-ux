import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { impersonationHeadersFromData, IMPERSONATION_STORAGE_KEY } from "@/lib/session/impersonation-headers"
import { useShellSession } from "@/components/providers/shell-session-provider"
import { syncSelectedRangeCookie } from "@/lib/range/sync-selected-range-cookie"
import { createIdentityOrder } from "@/lib/session/identity-order"
import { withSessionCookie } from "@/lib/session/mutation-queue"
import { toast } from "@/hooks/use-toast"

export { IMPERSONATION_STORAGE_KEY }
/** Dispatched on `window` after impersonation enter/exit (same tab). */
export const IMPERSONATION_CHANGED_EVENT = "impersonation-changed"

/** Cross-tab notification channel and localStorage key (carries username only, never secrets). */
const SYNC_CHANNEL = "lux_impersonation_sync"
const SYNC_STORAGE_KEY = "lux_impersonation_sync_v1"

/** Shared by the switch helpers below and the provider's listeners in this tab. */
const identityOrder = createIdentityOrder()

/** Call inside `withSessionCookie`, after the server has accepted the change. */
function broadcastImpersonationChange(username: string | null): void {
  const payload = { username, ts: Date.now() }
  identityOrder.local(payload.ts)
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

/** Written after the cookie, so a failed switch keeps the previous identity. */
function applyConfirmedImpersonation(username: string): void {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ username }))
  // Drop prior selected range so sidebar picks a valid range for the new scope.
  sessionStorage.removeItem(RANGE_STORAGE_KEY)
  syncSelectedRangeCookie(null)
  window.dispatchEvent(new Event(IMPERSONATION_CHANGED_EVENT))
  broadcastImpersonationChange(username)
}

/**
 * Start impersonating a user.
 *
 * The apiKey is POSTed to the session cookie (httpOnly, encrypted) and then
 * discarded from JS memory — it is never written to sessionStorage.
 * Only identifiers are persisted locally (never apiKey).
 * Cookie stores ludusPrincipal (User.name), ludusUserId, sshLogin via POST body.
 */
export function saveImpersonation(data: {
  apiKey: string
  ludusPrincipal: string
  ludusUserId: string
  sshLogin: string
}): Promise<void> {
  return withSessionCookie(async () => {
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
      const err = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(err.error || "Failed to start impersonation")
    }
    applyConfirmedImpersonation(data.ludusPrincipal)
  })
}

/**
 * Switch an admin session to the dedicated hotclone user. The API key stays
 * in the session cookie. Used when a Hot Clone source install starts, so the
 * GOAD page and its logs are scoped to that user.
 */
export function impersonateHotcloneOperator(): Promise<{ username: string }> {
  return withSessionCookie(async () => {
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
    applyConfirmedImpersonation(username)
    return { username }
  })
}

export function ImpersonationProvider({ children }: { children: React.ReactNode }) {
  // The server already knows who this page is for, so the banner is in the first paint.
  const shellImpersonation = useShellSession()?.impersonationUserId ?? null
  const [impersonation, setImpersonation] = useState<ImpersonationData | null>(
    shellImpersonation ? { username: shellImpersonation } : null,
  )
  const [exitingImpersonation, setExitingImpersonation] = useState(false)
  const exitingRef = useRef(false)
  const queryClient = useQueryClient()

  useEffect(() => {
    /** Identity from the cookie or another tab. A change is announced like a local one. */
    const applyNextIdentity = (next: ImpersonationData | null) => {
      if (exitingRef.current) return
      if ((readStorage()?.username ?? null) === (next?.username ?? null)) {
        setImpersonation(next)
        return
      }
      if (next) sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ username: next.username }))
      else sessionStorage.removeItem(STORAGE_KEY)
      sessionStorage.removeItem(RANGE_STORAGE_KEY)
      window.dispatchEvent(new Event(IMPERSONATION_CHANGED_EVENT))
    }

    const syncFromCookie = () => {
      if (exitingRef.current) return
      const isLatest = identityOrder.beginRead()
      fetch("/api/auth/impersonate")
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { impersonating: boolean; username: string | null } | null) => {
          if (!data || exitingRef.current || !isLatest()) return
          const next = data.impersonating && data.username ? { username: data.username } : null
          applyNextIdentity(next)
        })
        .catch(() => {})
    }

    // Re-read when the same-tab code dispatches our custom event after writing
    // to sessionStorage.
    const handleChanged = () => {
      identityOrder.local(0)
      if (exitingRef.current) return
      const next = readStorage()
      setImpersonation(next)
      queryClient.clear()
    }
    window.addEventListener(IMPERSONATION_CHANGED_EVENT, handleChanged)

    // EffectiveScopeProvider seeded sessionStorage from the server's scope before
    // this effect ran. The cookie is authoritative if it has changed since.
    setImpersonation(readStorage())
    syncFromCookie()

    // Cross-tab sync via localStorage storage event (only fires in OTHER tabs).
    const handleStorage = (e: StorageEvent) => {
      if (e.key === SYNC_STORAGE_KEY && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue) as { username?: string | null; ts?: number }
          if (!identityOrder.accept(parsed.ts)) return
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
        channel.onmessage = (event: MessageEvent<{ username?: string | null; ts?: number }>) => {
          if (!identityOrder.accept(event.data?.ts)) return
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
   * 2. Clear cookie + local range under the overlay. If the server does not
   *    confirm, the overlay goes away and the impersonation stays as it was.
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

    void withSessionCookie(async () => {
      const res = await fetch("/api/auth/impersonate", { method: "DELETE" }).catch(() => null)
      // 401: the session itself is gone, so the next page is the login page.
      if (!res?.ok && res?.status !== 401) {
        exitingRef.current = false
        setExitingImpersonation(false)
        toast({
          variant: "destructive",
          title: "Still impersonating",
          description: "LUX could not end the impersonation. Try again.",
        })
        return
      }
      sessionStorage.removeItem(STORAGE_KEY)
      sessionStorage.removeItem(RANGE_STORAGE_KEY)
      syncSelectedRangeCookie(null)
      if (res.ok) broadcastImpersonationChange(null)

      window.location.assign(new URL(target, window.location.origin).href)
    })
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
