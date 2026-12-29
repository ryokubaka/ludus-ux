"use client"

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  fetchClientEffectiveScopeTag,
  readClientEffectiveScopeTagSync,
  readImpersonationUsernameSync,
  readLoginUsernameSync,
} from "@/lib/session/effective-scope"
import { AUTH_CHANGED_EVENT, clearLuxClientAuthState } from "@/lib/session/client-auth-state"
import { fetchCurrentLogin } from "@/lib/session/session-fetch"
import { loginReplaced, scopeTagWithView, seedScopeStorage, splitScopeTag } from "@/lib/session/client-scope"
import { IMPERSONATION_CHANGED_EVENT } from "@/lib/session/impersonation-context"

const EffectiveScopeContext = createContext<string>("_guest|self")

/**
 * One scope tag for every query key and the persisted cache.
 *
 * The first client render uses the server's tag, so prefetched queries match
 * their keys. Later changes come from login/logout and impersonation events
 * (including those mirrored from other tabs), then `/api/auth/session` confirms
 * them. The provider remounts when the server sends a different tag.
 */
export function EffectiveScopeProvider({
  initialScopeTag,
  children,
}: {
  initialScopeTag: string
  children: React.ReactNode
}) {
  const [tag, setTag] = useState(initialScopeTag)
  const tagRef = useRef(tag)
  tagRef.current = tag

  // Layout effects run before any query's fetch effect, so the first request
  // already sends the right impersonation header.
  useLayoutEffect(() => {
    try {
      seedScopeStorage(initialScopeTag, sessionStorage)
    } catch {
      /* private mode */
    }
  }, [initialScopeTag])

  useLayoutEffect(() => {
    // Bumps on every change so an older session response cannot undo a newer one.
    let latest = 0
    const confirm = () => {
      const generation = ++latest
      void fetchClientEffectiveScopeTag()
        .then((next) => {
          if (latest !== generation) return
          // The session could not be read. That is not a different user.
          if (splitScopeTag(next).login === "_unknown") return
          setTag(next)
        })
        .catch(() => {})
    }
    const onAuth = () => {
      setTag(readLoginUsernameSync() ? readClientEffectiveScopeTagSync() : "_guest|self")
      confirm()
    }
    const onImpersonation = () => {
      const view = readImpersonationUsernameSync()
      setTag((current) => scopeTagWithView(current, view))
      confirm()
    }
    // Another tab can sign out or sign in as someone else, and sends no event
    // here. This page's data and its server-rendered shell belong to the old
    // login, so drop them and load the page again.
    let leaving = false
    const onVisible = () => {
      if (document.visibilityState !== "visible" || leaving) return
      void fetchCurrentLogin().then((login) => {
        if (leaving || login === undefined || !loginReplaced(tagRef.current, login)) return
        leaving = true
        clearLuxClientAuthState()
        try {
          sessionStorage.removeItem("lux_selected_range")
        } catch {
          /* private mode */
        }
        window.location.reload()
      })
    }
    confirm()
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener(AUTH_CHANGED_EVENT, onAuth)
    window.addEventListener(IMPERSONATION_CHANGED_EVENT, onImpersonation)
    return () => {
      latest++
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener(AUTH_CHANGED_EVENT, onAuth)
      window.removeEventListener(IMPERSONATION_CHANGED_EVENT, onImpersonation)
    }
  }, [])

  return (
    <EffectiveScopeContext.Provider value={tag}>
      {children}
    </EffectiveScopeContext.Provider>
  )
}

export function useEffectiveScopeTag(): string {
  return useContext(EffectiveScopeContext)
}
