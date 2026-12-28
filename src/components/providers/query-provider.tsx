"use client"

/**
 * QueryProvider: single QueryClientProvider + manual localStorage persistence (no
 * PersistQueryClientProvider) to avoid the isRestoring flash on SSR-hydrated data.
 * Restore fills only keys missing from HydrationBoundary; persist is 1s debounced.
 * Cache key: `lux_query_cache_v2:${scope}` per effective user / impersonation view.
 */

import { useState, useEffect } from "react"
import { QueryClientProvider, dehydrate, useQueryClient } from "@tanstack/react-query"
import { ReactQueryDevtools } from "@tanstack/react-query-devtools"
import { makeQueryClient } from "@/lib/ui/query-client"
import { LEGACY_LUX_QUERY_CACHE_KEY } from "@/lib/session/effective-scope"
import { isSignedInScopeTag } from "@/lib/session/client-scope"
import { isVolatileQueryKey } from "@/lib/ui/query-keys"
import {
  EffectiveScopeProvider,
  useEffectiveScopeTag,
} from "@/lib/session/effective-scope-context"
import { ShellSessionProvider, type ShellSessionSnapshot } from "@/components/providers/shell-session-provider"

const MAX_AGE_MS = 24 * 60 * 60 * 1000 // 24 h
/** Raise when a persisted query changes shape. Older copies are dropped, not restored. */
const CACHE_SHAPE = 2
const cacheKeyFor = (scopeTag: string) => `lux_query_cache_v2:${encodeURIComponent(scopeTag)}`

interface PersistedQuery {
  queryKey: unknown[]
  state: { data: unknown; status: string }
}

interface PersistedClient {
  timestamp: number
  shape?: number
  clientState?: { queries?: PersistedQuery[] }
}

function QueryPersistenceLayer() {
  const scopeTag = useEffectiveScopeTag()
  const queryClient = useQueryClient()

  useEffect(() => {
    // Without a login there is no owner for the bucket, and the next user would read it.
    if (!isSignedInScopeTag(scopeTag)) return
    const CACHE_KEY = cacheKeyFor(scopeTag)

    try {
      localStorage.removeItem(LEGACY_LUX_QUERY_CACHE_KEY)
      // Shared by every login in releases before 1.8.0.
      localStorage.removeItem(cacheKeyFor("_pending|self"))
    } catch {
      /* ignore */
    }

    try {
      const raw = localStorage.getItem(CACHE_KEY)
      if (raw) {
        const stored = JSON.parse(raw) as PersistedClient
        if (stored.shape === CACHE_SHAPE && Date.now() - stored.timestamp <= MAX_AGE_MS) {
          for (const q of stored.clientState?.queries ?? []) {
            if (
              q.state.status === "success" &&
              !isVolatileQueryKey(q.queryKey) &&
              queryClient.getQueryData(q.queryKey) === undefined
            ) {
              queryClient.setQueryData(q.queryKey, q.state.data)
            }
          }
        } else {
          localStorage.removeItem(CACHE_KEY)
        }
      }
    } catch {
      /* malformed JSON or private-browsing quota */
    }

    let saveTimer: ReturnType<typeof setTimeout> | null = null

    const persist = () => {
      try {
        const state = dehydrate(queryClient, {
          shouldDehydrateQuery: (q) =>
            q.state.status === "success" &&
            !isVolatileQueryKey(q.queryKey) &&
            (q.queryKey[0] !== "@sc" || q.queryKey[1] === scopeTag),
        })
        localStorage.setItem(
          CACHE_KEY,
          JSON.stringify({ timestamp: Date.now(), shape: CACHE_SHAPE, clientState: state }),
        )
      } catch {
        /* localStorage full or unavailable */
      }
    }

    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(persist, 1_000)
    })

    return () => {
      if (saveTimer) clearTimeout(saveTimer)
      unsubscribe()
    }
  }, [queryClient, scopeTag])

  return null
}

/** Refetch live Ludus state when the tab becomes visible again. */
function QueryVisibilityRefresh() {
  const queryClient = useQueryClient()

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return
      void queryClient.invalidateQueries({
        predicate: (q) => isVolatileQueryKey(q.queryKey),
      })
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => document.removeEventListener("visibilitychange", onVisible)
  }, [queryClient])

  return null
}

function QueryProviderMounted({
  children,
  initialScopeTag,
  shellSession,
}: {
  children: React.ReactNode
  initialScopeTag: string
  shellSession: ShellSessionSnapshot | null
}) {
  const [queryClient] = useState(makeQueryClient)

  return (
    <QueryClientProvider client={queryClient}>
      <EffectiveScopeProvider initialScopeTag={initialScopeTag}>
        <ShellSessionProvider value={shellSession}>
          <QueryPersistenceLayer />
          <QueryVisibilityRefresh />
          {children}
        </ShellSessionProvider>
        {process.env.NODE_ENV === "development" ? (
          <ReactQueryDevtools initialIsOpen={false} buttonPosition="bottom-left" />
        ) : null}
      </EffectiveScopeProvider>
    </QueryClientProvider>
  )
}

export function QueryProvider({
  children,
  initialScopeTag,
  shellSession,
}: {
  children: React.ReactNode
  initialScopeTag: string
  shellSession: ShellSessionSnapshot | null
}) {
  const mountKey = initialScopeTag

  return (
    <QueryProviderMounted
      key={mountKey}
      initialScopeTag={initialScopeTag}
      shellSession={shellSession}
    >
      {children}
    </QueryProviderMounted>
  )
}
