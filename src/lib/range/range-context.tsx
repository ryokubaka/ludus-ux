"use client"

import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { RangeAccessEntry } from "@/lib/core/types"
import { queryKeys } from "@/lib/ui/query-keys"
import { STALE } from "@/lib/ui/query-client"
import { extractArray } from "@/lib/core/utils"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { readImpersonationHeadersFromSessionStorage } from "@/lib/session/impersonation-headers"
import { syncSelectedRangeCookie } from "@/lib/range/sync-selected-range-cookie"

export interface RangeContextValue {
  ranges: RangeAccessEntry[]
  selectedRangeId: string | null
  /** True while accessible ranges have no data yet (initial load). */
  loading: boolean
  /** True during any accessible-ranges fetch (initial or background). */
  rangesFetching: boolean
  /** When true, selectRange ignores clicks on ranges other than the current one. */
  rangeSelectionLocked: boolean
  setRangeSelectionLocked: (locked: boolean) => void
  selectRange: (rangeId: string) => void
  refreshRanges: () => Promise<void>
  forgetRange: (rangeId: string) => Promise<void>
}

const RangeContext = createContext<RangeContextValue>({
  ranges: [],
  selectedRangeId: null,
  loading: true,
  rangesFetching: false,
  rangeSelectionLocked: false,
  setRangeSelectionLocked: () => {},
  selectRange: () => {},
  refreshRanges: async () => {},
  forgetRange: async () => {},
})

const STORAGE_KEY = "lux_selected_range"

/**
 * How long an explicit `selectRange` of an id missing from the accessible list
 * is kept while the list catches up (a range a deploy just created).
 */
const PENDING_SELECTION_MS = 60_000
const PENDING_RETRY_MS = 2_000

function readStoredRange(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

function writeStoredRange(rangeId: string | null): void {
  try {
    if (rangeId) sessionStorage.setItem(STORAGE_KEY, rangeId)
    else sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // A blocked or full store must not take down the shell on refresh.
  }
}

async function fetchAccessibleRanges(): Promise<RangeAccessEntry[]> {
  const res = await fetch("/api/proxy/ranges/accessible", {
    headers: readImpersonationHeadersFromSessionStorage(),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error || `Failed to load accessible ranges (HTTP ${res.status})`)
  }
  const data = await res.json()
  const list = extractArray<RangeAccessEntry>(data)
  return [...list].sort((a, b) => (a.rangeNumber ?? 9999) - (b.rangeNumber ?? 9999))
}

function accessibleRangesPredicate(q: { queryKey: unknown }): boolean {
  const k = q.queryKey
  return (
    Array.isArray(k) &&
    k.length >= 4 &&
    k[0] === "@sc" &&
    k[2] === "ranges" &&
    k[3] === "accessible"
  )
}

export function RangeProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient()
  const rangesScopeTag = useEffectiveScopeTag()
  const [selectedRangeId, setSelectedRangeState] = useState<string | null>(null)
  /** Same value as the state, readable in a callback before the next render. */
  const selectedRangeRef = useRef<string | null>(null)
  const setSelectedRangeId = useCallback((rangeId: string | null) => {
    selectedRangeRef.current = rangeId
    setSelectedRangeState(rangeId)
  }, [])
  const [rangeSelectionLocked, setRangeSelectionLocked] = useState(false)
  const [tabVisible, setTabVisible] = useState(true)

  useEffect(() => {
    const onVisibility = () => setTabVisible(document.visibilityState === "visible")
    onVisibility()
    document.addEventListener("visibilitychange", onVisibility)
    return () => document.removeEventListener("visibilitychange", onVisibility)
  }, [])

  /** Explicit selection not yet in the accessible list; see PENDING_SELECTION_MS. */
  const pendingSelectionRef = useRef<{ id: string; at: number } | null>(null)

  const { data: ranges = [], isLoading, isFetching: rangesFetching, status } = useQuery({
    queryKey: queryKeys.accessibleRangesList(rangesScopeTag),
    queryFn: fetchAccessibleRanges,
    staleTime: STALE.acl,
    refetchInterval: tabVisible ? 45_000 : 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  })

  // Keep sidebar/dashboard range across navigation and range-list refetches.
  // Only fall back to the first range when there is no valid in-memory or
  // persisted choice.  Do not clear sessionStorage on transient [] (errors,
  // cache clears, key churn) — that used to snap users back to the default
  // range after e.g. leaving GOAD for the dashboard.  Impersonation enter/exit
  // still clears selection via `impersonation-changed` before this runs.
  useEffect(() => {
    if (isLoading) return

    // A range a deploy just created is selected before the list refetches.
    // Keep that choice (and keep asking) instead of snapping to the first range.
    const pending = pendingSelectionRef.current
    if (pending && selectedRangeId === pending.id && !ranges.some((r) => r.rangeID === pending.id)) {
      if (Date.now() - pending.at < PENDING_SELECTION_MS) {
        if (rangesFetching) return
        const t = window.setTimeout(() => {
          void queryClient.invalidateQueries({ predicate: accessibleRangesPredicate })
        }, PENDING_RETRY_MS)
        return () => window.clearTimeout(t)
      }
      pendingSelectionRef.current = null
    }

    if (ranges.length === 0) {
      if (status === "success") {
        setSelectedRangeId(null)
        writeStoredRange(null)
        syncSelectedRangeCookie(null)
      }
      return
    }

    const saved = readStoredRange()

    if (selectedRangeId && ranges.some((r) => r.rangeID === selectedRangeId)) {
      if (pendingSelectionRef.current?.id === selectedRangeId) pendingSelectionRef.current = null
      if (saved !== selectedRangeId) {
        writeStoredRange(selectedRangeId)
        syncSelectedRangeCookie(selectedRangeId)
      }
      return
    }

    if (saved && ranges.some((r) => r.rangeID === saved)) {
      setSelectedRangeId(saved)
      syncSelectedRangeCookie(saved)
      return
    }

    const first = ranges[0].rangeID
    setSelectedRangeId(first)
    writeStoredRange(first)
    syncSelectedRangeCookie(first)
  }, [ranges, isLoading, status, selectedRangeId, rangesFetching, queryClient, setSelectedRangeId])

  const selectRange = useCallback((rangeId: string) => {
    if (rangeSelectionLocked && rangeId !== selectedRangeRef.current) return
    pendingSelectionRef.current = { id: rangeId, at: Date.now() }
    writeStoredRange(rangeId)
    syncSelectedRangeCookie(rangeId)
    setSelectedRangeId(rangeId)
    window.dispatchEvent(new Event("range-changed"))
  }, [rangeSelectionLocked, setSelectedRangeId])

  const refreshRanges = useCallback(async () => {
    // Invalidate every scoped copy of the accessible-ranges query — a single
    // exact refetch can miss the active observer's key after impersonation /
    // scope hydration timing, leaving deleted ranges visible in the sidebar.
    await queryClient.invalidateQueries({ predicate: accessibleRangesPredicate })
  }, [queryClient])

  /**
   * Drop a deleted range from the sidebar immediately, then refetch.
   * The button shows `selectedRangeId` even when that id is no longer in the list,
   * so selection has to move in the same update.
   */
  const forgetRange = useCallback(async (rangeId: string) => {
    const id = rangeId.trim()
    if (!id) return
    queryClient.setQueriesData<RangeAccessEntry[]>(
      { predicate: accessibleRangesPredicate },
      (current) => (Array.isArray(current) ? current.filter((r) => r.rangeID !== id) : current),
    )
    if (selectedRangeRef.current === id) {
      const next = queryClient
        .getQueriesData<RangeAccessEntry[]>({ predicate: accessibleRangesPredicate })
        .flatMap(([, data]) => (Array.isArray(data) ? data : []))
        .find((r) => r.rangeID !== id)?.rangeID ?? null
      writeStoredRange(next)
      syncSelectedRangeCookie(next)
      setSelectedRangeId(next)
    }
    await queryClient.invalidateQueries({ predicate: accessibleRangesPredicate })
  }, [queryClient, setSelectedRangeId])

  useEffect(() => {
    let refetchTimer: ReturnType<typeof setTimeout> | undefined
    const handler = () => {
      pendingSelectionRef.current = null
      setSelectedRangeId(null)
      writeStoredRange(null)
      syncSelectedRangeCookie(null)
      // After the render that moves the query to the new user's key. Refetching
      // now would store the new user's ranges under the old key.
      refetchTimer = setTimeout(() => {
        void queryClient.invalidateQueries({ predicate: accessibleRangesPredicate })
      }, 0)
    }
    window.addEventListener("impersonation-changed", handler)
    return () => {
      clearTimeout(refetchTimer)
      window.removeEventListener("impersonation-changed", handler)
    }
  }, [queryClient, setSelectedRangeId])

  const value = useMemo<RangeContextValue>(
    () => ({
      ranges,
      selectedRangeId,
      loading: isLoading,
      rangesFetching,
      rangeSelectionLocked,
      setRangeSelectionLocked,
      selectRange,
      refreshRanges,
      forgetRange,
    }),
    // setRangeSelectionLocked is a stable useState setter.
    [ranges, selectedRangeId, isLoading, rangesFetching, rangeSelectionLocked, selectRange, refreshRanges, forgetRange],
  )

  return <RangeContext.Provider value={value}>{children}</RangeContext.Provider>
}

export function useRange() {
  return useContext(RangeContext)
}
