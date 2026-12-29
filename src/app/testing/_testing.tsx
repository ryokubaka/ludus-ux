"use client"

import { useState, useEffect, useCallback, useRef, useMemo } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { STALE } from "@/lib/ui/query-client"
import { queryKeys } from "@/lib/ui/query-keys"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { LogViewerCompound } from "@/components/range/log-viewer"
import {
  Shield,
  ShieldOff,
  Plus,
  Trash2,
  RefreshCw,
  Loader2,
  Globe,
  Network,
  AlertTriangle,
  Camera,
  Activity,
  ScrollText,
  Server,
  Clock,
  Unlock,
  ChevronLeft,
  ChevronRight,
} from "lucide-react"
import Link from "next/link"
import { ludusApi, getImpersonationHeaders } from "@/lib/ui/api"
import { fetchPersistedRangeStatuses } from "@/lib/ui/range-pb-status"
import type { RangeObject } from "@/lib/core/types"
import type { LuxRangeTestingEvent, RangeLogMarkerEnrichment } from "@/lib/logs/range-log-marker-types"
import type { RangeOp, RangeOpStatus } from "@/lib/range/range-op-store"
import { tryToastLudusSlowHttpError } from "@/lib/ludus/ludus-timeout-ui"
import { useToast } from "@/hooks/use-toast"
import { cn } from "@/lib/core/utils"
import { appendStreamLines } from "@/lib/logs/log-buffer"
import { followDeployLogStream } from "@/lib/logs/deploy-log-follow"
import type { DeployLogStreamCursor } from "@/lib/logs/deploy-log-stream-cursor"
import { useVisibleInterval } from "@/lib/ui/use-visible-interval"
import { useConfirm } from "@/hooks/use-confirm"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { useRange } from "@/lib/range/range-context"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { useScopeGeneration } from "@/hooks/use-scope-generation"
import {
  prefetchTestingStopEfiForSelectedRange,
  sessionPreviewToNotice,
} from "@/lib/testing/prefetch-testing-stop-efi"
import {
  clearSessionEfiStopPreview,
  readSessionEfiStopPreview,
} from "@/lib/testing/testing-stop-efi-session"

// ── parseEntry lives outside the component (pure, no deps) ───────────────────

/** Parse a raw allowedDomains entry back into { type, raw, display }. */
function parseEntry(entry: string): { type: "domain" | "ip"; raw: string; display: string } {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(entry.trim())) {
    return { type: "ip", raw: entry.trim(), display: entry.trim() }
  }
  const m = entry.match(/^([^\s(]+)\s*(\(.*\))?$/)
  const domain = m ? m[1] : entry.trim()
  return { type: "domain", raw: domain, display: entry.trim() }
}

/**
 * Find a range row from GET /api/range/pb-status (or Ludus fallback) for an
 * accessible-range id. Strict `===` often failed when Ludus/PB used different
 * casing or when JSON used `rangeId` vs `rangeID` — which hid the status dots.
 *
 * Implemented in `range-pb-status.ts`; the dashboard uses the same helper so
 * both pages classify persisted state the same way.
 */

/** After this many seconds of a running testing op, offer UI unlock (clears server-side DB lock only). */
const STUCK_TESTING_OP_UI_UNLOCK_SEC = 90

/** `useConfirm` scope: allow/remove domain prompts render inside the Allowed Domains card, not the Testing Mode card. */
const CONFIRM_SCOPE_TESTING_ALLOWLIST = "testing-allowlist"

// ── DB-backed pending allow/deny helpers ─────────────────────────────────────
// Calls our Next.js API route at /api/range/pending-allows which persists
// pending ops in SQLite.  State survives logout, browser switch, restarts.
// The server GET endpoint also reconciles pending ops against the live Ludus
// allowedDomains list, so the client never needs to reconcile locally.

async function fetchPendingAllows(
  rangeId: string,
  impHeaders: Record<string, string>,
): Promise<{ adds: string[]; removes: string[] }> {
  try {
    const res = await fetch(
      `/api/range/pending-allows?rangeId=${encodeURIComponent(rangeId)}`,
      { headers: { ...impHeaders } },
    )
    if (!res.ok) {
      console.error("[pending-allows] GET failed:", res.status, await res.text().catch(() => ""))
      return { adds: [], removes: [] }
    }
    const data = await res.json()
    return data
  } catch (err) {
    console.error("[pending-allows] GET error:", err)
    return { adds: [], removes: [] }
  }
}

async function postPendingAllow(
  rangeId: string,
  entry: string,
  opType: "add" | "remove",
  impHeaders: Record<string, string>,
): Promise<boolean> {
  try {
    const res = await fetch("/api/range/pending-allows", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...impHeaders },
      body: JSON.stringify({ rangeId, entry, opType }),
    })
    if (!res.ok) {
      console.error("[pending-allows] POST failed:", res.status, await res.text().catch(() => ""))
      return false
    }
    return true
  } catch (err) {
    console.error("[pending-allows] POST error:", err)
    return false
  }
}

async function fetchAllowedDomains(
  rangeId: string,
  impHeaders: Record<string, string>,
): Promise<string[]> {
  try {
    const res = await fetch(
      `/api/range/allowed-domains?rangeId=${encodeURIComponent(rangeId)}`,
      { headers: { ...impHeaders } },
    )
    if (!res.ok) return []
    const data = await res.json()
    return data.allowedDomains ?? []
  } catch {
    return []
  }
}

async function deletePendingAllows(
  rangeId: string,
  entries: string[],
  opType: "add" | "remove",
  impHeaders: Record<string, string>,
): Promise<void> {
  if (entries.length === 0) return
  try {
    await fetch("/api/range/pending-allows", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", ...impHeaders },
      body: JSON.stringify({ rangeId, entries, opType }),
    })
  } catch (err) {
    console.warn("[testing] deletePendingAllows failed:", (err as Error).message)
  }
}

async function postTestingAllowlistActivity(
  rangeId: string,
  opType: "testing_allow_add" | "testing_allow_remove",
  detail: string,
  success: boolean,
  impHeaders: Record<string, string>,
): Promise<void> {
  const d = detail.trim().slice(0, 500)
  if (!d) return
  try {
    await fetch("/api/range/testing-activity", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", ...impHeaders },
      body: JSON.stringify({ rangeId, opType, detail: d, success }),
    })
  } catch (err) {
    console.warn("[testing] postTestingAllowlistActivity failed:", (err as Error).message)
  }
}

/** LUX-persisted testing on/off events (Ludus does not add matching deploy-history rows). */
const TESTING_ACTIVITY_PAGE_SIZE = 5

function TestingModeMarkersCard({ events }: { events: LuxRangeTestingEvent[] }) {
  const [page, setPage] = useState(0)

  const totalPages = events.length === 0 ? 0 : Math.ceil(events.length / TESTING_ACTIVITY_PAGE_SIZE)
  const safePage = totalPages === 0 ? 0 : Math.min(page, totalPages - 1)
  const sliceStart = safePage * TESTING_ACTIVITY_PAGE_SIZE
  const pageEvents = events.slice(sliceStart, sliceStart + TESTING_ACTIVITY_PAGE_SIZE)

  useEffect(() => {
    if (events.length === 0) {
      setPage(0)
      return
    }
    const tp = Math.ceil(events.length / TESTING_ACTIVITY_PAGE_SIZE)
    setPage((p) => Math.min(p, tp - 1))
  }, [events.length])

  return (
    <Card className="border-muted">
      <CardHeader className="pb-3">
        <CardTitle className="text-sm flex items-center gap-2">
          <ScrollText className="h-4 w-4 text-muted-foreground" />
          Testing mode activity
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 pt-0">
        {events.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No activity yet. Testing mode toggles and allowlist changes appear here with time and outcome.
          </p>
        ) : (
          <>
            <ul className="space-y-2 text-xs">
              {pageEvents.map((e) => {
                const when = new Date(e.completedAt).toLocaleString()
                const verb =
                  e.opType === "testing_start"
                    ? "Turn on"
                    : e.opType === "testing_stop"
                      ? "Turn off"
                      : e.opType === "testing_allow_add"
                        ? "Allow"
                        : e.opType === "testing_allow_remove"
                          ? "Remove"
                          : e.opType
                return (
                  <li key={e.id} className="rounded-md border border-border/60 bg-muted/20 p-2">
                    <div className="flex flex-wrap items-center gap-2 justify-between">
                      <span className="text-muted-foreground">{when}</span>
                      <div className="flex items-center gap-1.5">
                        <Badge variant="secondary" className="text-[10px]">
                          {verb}
                        </Badge>
                        <Badge variant={e.success ? "success" : "destructive"} className="text-[10px]">
                          {e.success ? "ok" : "fail"}
                        </Badge>
                      </div>
                    </div>
                    {e.detail ? (
                      <code className="mt-1 block break-all font-mono text-[10px] text-muted-foreground">
                        {e.detail}
                      </code>
                    ) : null}
                  </li>
                )
              })}
            </ul>
            {totalPages > 1 && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/50">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1"
                  disabled={safePage <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  Newer
                </Button>
                <span className="text-[10px] text-muted-foreground tabular-nums">
                  Page {safePage + 1} of {totalPages}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                >
                  Older
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}

// ── Component ─────────────────────────────────────────────────────────────────

/** Remounts for a new effective user, so nothing the last one loaded or typed stays on screen. */
export function TestingPageClient() {
  const { id } = useScopeGeneration()
  return <TestingPage key={id} />
}

function TestingPage() {
  const { toast } = useToast()
  const queryClient = useQueryClient()
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()

  // ── Global range context — single source of truth for which range is active.
  // selectedRangeId is persisted to sessionStorage and shared with the sidebar,
  // so changing the range anywhere in the app instantly updates this page too.
  const {
    ranges: contextRanges,   // RangeAccessEntry[] — same list as the sidebar
    selectedRangeId,         // string | null — driven by sidebar & local selector
    selectRange,             // updates global context + sessionStorage
    setRangeSelectionLocked,
    loading: rangesLoading,
  } = useRange()
  const scopeTag = useEffectiveScopeTag()

  // ── Bulk PB status for selector dots (all accessible ranges) ─────────────
  // One ?rangeIds= request replaces the old per-range N+1 queries and covers
  // group-shared ranges. Selected-range refreshes reuse this cache.
  const rangeIds = useMemo(
    () => contextRanges.map((r) => r.rangeID).filter((id): id is string => !!id),
    [contextRanges],
  )
  const bulkStatusKey = useMemo(
    () => queryKeys.rangePbStatusBulk(scopeTag, rangeIds),
    [scopeTag, rangeIds],
  )
  const { data: testingStatuses, isFetching: testingStatusesFetching } = useQuery({
    queryKey: bulkStatusKey,
    queryFn: () => fetchPersistedRangeStatuses(rangeIds),
    enabled: !rangesLoading && rangeIds.length > 0,
    staleTime: STALE.realtime,
    refetchOnWindowFocus: true,
  })
  const statusByRangeId = testingStatuses?.ranges ?? {}

  // Ref so closures (effects, intervals, callbacks) always read the LATEST
  // selectedRangeId without needing it in every dependency array.
  const selectedRangeIdRef = useRef<string | null>(null)
  useEffect(() => { selectedRangeIdRef.current = selectedRangeId }, [selectedRangeId])

  /** EFI enroll notice for Start confirm / toast (set in handleToggle). */
  const efiStartNoticeRef = useRef<{ notice: string; count: number } | null>(null)

  // Fill the UEFI preview once per range. A saved session skips the network so
  // opening this page does not SSH-probe every VM again.
  useEffect(() => {
    if (rangesLoading || !selectedRangeId) return
    prefetchTestingStopEfiForSelectedRange(selectedRangeId)
  }, [rangesLoading, selectedRangeId])

  // ── Selected range status (from the bulk status cache) ──────────────────
  const status = selectedRangeId ? statusByRangeId[selectedRangeId] ?? null : null
  const statusLoading = testingStatusesFetching

  // New VMs after deploy — drop session so next Start re-probes.
  const prevRangeStateRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const next = status?.rangeState
    const prev = prevRangeStateRef.current
    prevRangeStateRef.current = next
    if (!selectedRangeId || !prev || !next) return
    const wasDeploying = prev === "DEPLOYING" || prev === "WAITING"
    if (wasDeploying && next === "SUCCESS") {
      clearSessionEfiStopPreview(selectedRangeId)
    }
  }, [selectedRangeId, status?.rangeState])

  const refreshRangeStatus = useCallback(
    (_rangeId: string) =>
      queryClient.refetchQueries({ queryKey: bulkStatusKey }),
    [queryClient, bulkStatusKey],
  )

  /** Refetch PB toggle state + LUX activity log after a testing op settles. */
  const refetchTestingPageData = useCallback(
    async (rangeId: string) => {
      await Promise.all([
        queryClient.refetchQueries({ queryKey: bulkStatusKey }),
        queryClient.refetchQueries({ queryKey: queryKeys.rangeLogEnrichment(scopeTag, rangeId) }),
      ])
    },
    [queryClient, scopeTag, bulkStatusKey],
  )

  const refreshAllRangeStatusDots = useCallback(() => {
    void queryClient.refetchQueries({ queryKey: bulkStatusKey })
  }, [queryClient, bulkStatusKey])
  const [toggling, setToggling] = useState(false)

  // ── Allowed domains (fetched via dedicated endpoint) ─────────────────────
  // Uses /api/range/allowed-domains which queries both the standard Ludus API
  // and the admin API (root key) as fallback.  This is more reliable than
  // relying on status.allowedDomains from GET /range, which sometimes comes
  // back empty due to the Ludus/PocketBase sync bug.
  const [serverAllowedDomains, setServerAllowedDomains] = useState<string[]>([])

  const refreshAllowedDomains = useCallback(async (rangeId: string) => {
    const domains = await fetchAllowedDomains(rangeId, getImpersonationHeaders())
    if (selectedRangeIdRef.current === rangeId) {
      setServerAllowedDomains(domains)
    }
    return domains
  }, [])

  // ── Persistent pending allow/deny tracking ────────────────────────────────
  const [pendingAdds, setPendingAdds]       = useState<string[]>([])
  const [pendingRemoves, setPendingRemoves] = useState<string[]>([])
  const hasPendingOps = pendingAdds.length > 0 || pendingRemoves.length > 0

  const refreshPending = useCallback(async (rangeId: string) => {
    const result = await fetchPendingAllows(rangeId, getImpersonationHeaders())
    if (selectedRangeIdRef.current === rangeId) {
      setPendingAdds(result.adds)
      setPendingRemoves(result.removes)
    }
  }, [])

  /**
   * Client-side reconciliation: compare pending state against the live
   * allowedDomains fetched from the dedicated endpoint (which tries the
   * admin API as a fallback).
   */
  const reconcilePending = useCallback(async (
    rangeId: string,
    liveDomains: string[],
    currentAdds: string[],
    currentRemoves: string[],
  ) => {
    const serverRaws = liveDomains.map(e => parseEntry(e).raw)
    const impHeaders = getImpersonationHeaders()

    const confirmedAdds = currentAdds.filter(a => serverRaws.includes(a))
    const confirmedRemoves = currentRemoves.filter(r => !serverRaws.includes(r))
    const stillSelected = () => selectedRangeIdRef.current === rangeId

    if (confirmedAdds.length > 0) {
      await deletePendingAllows(rangeId, confirmedAdds, "add", impHeaders)
      if (stillSelected()) setPendingAdds((prev: string[]) => prev.filter(a => !confirmedAdds.includes(a)))
    }
    if (confirmedRemoves.length > 0) {
      await deletePendingAllows(rangeId, confirmedRemoves, "remove", impHeaders)
      if (stillSelected()) setPendingRemoves((prev: string[]) => prev.filter(r => !confirmedRemoves.includes(r)))
    }
  }, [])

  // Load pending ops + allowed domains when the selected range changes
  useEffect(() => {
    if (!selectedRangeId) {
      setPendingAdds([]); setPendingRemoves([]); setServerAllowedDomains([])
      return
    }
    refreshPending(selectedRangeId)
    refreshAllowedDomains(selectedRangeId)
  }, [selectedRangeId, refreshPending, refreshAllowedDomains])

  // Auto-poll while pending ops are outstanding
  useVisibleInterval(async () => {
    const rangeId = selectedRangeIdRef.current
    if (!rangeId) return
    const [domains, pendingResult] = await Promise.all([
      fetchAllowedDomains(rangeId, getImpersonationHeaders()),
      fetchPendingAllows(rangeId, getImpersonationHeaders()),
    ])
    if (selectedRangeIdRef.current !== rangeId) return
    setServerAllowedDomains(domains)
    setPendingAdds(pendingResult.adds)
    setPendingRemoves(pendingResult.removes)
    if (pendingResult.adds.length > 0 || pendingResult.removes.length > 0) {
      await reconcilePending(rangeId, domains, pendingResult.adds, pendingResult.removes)
    }
  }, hasPendingOps && selectedRangeId ? 3000 : null)

  // ── Derived displayed list ────────────────────────────────────────────────
  // (server list − pendingRemoves) ∪ pendingAdds not yet on server
  const displayedAllowed = useMemo(() => {
    return [
      ...serverAllowedDomains.filter(
        (e: string) => !pendingRemoves.some((r: string) => r === parseEntry(e).raw)
      ),
      ...pendingAdds.filter(
        (add: string) => !serverAllowedDomains.some((s: string) => parseEntry(s).raw === add)
      ),
    ]
  }, [serverAllowedDomains, pendingAdds, pendingRemoves])

  // DB-backed operation tracking — persists across page refreshes.
  // null = no active op;  object = op is pending or running
  const [activeOp, setActiveOp] = useState<Pick<RangeOp, "id" | "opType" | "status" | "startedAt"> | null>(null)
  // true while the initial pollOp is in flight (prevents accidental clicks)
  const [opInitialising, setOpInitialising] = useState(false)

  /** Op finished — refetch PB toggle + activity log, then clear local op lock. */
  const settleTestingOp = useCallback(
    async (rangeId: string) => {
      await refetchTestingPageData(rangeId)
      refreshAllRangeStatusDots()
      await refreshAllowedDomains(rangeId)
      if (selectedRangeIdRef.current === rangeId) setActiveOp(null)
    },
    [refetchTestingPageData, refreshAllRangeStatusDots, refreshAllowedDomains],
  )

  // Elapsed-time ticker state (effect is placed after opInProgress is derived below)
  const [elapsedSec, setElapsedSec] = useState(0)

  // ── Log panel ─────────────────────────────────────────────────────────────
  const [showLogs, setShowLogs] = useState(false)
  const [logLines, setLogLines] = useState<string[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const abortRef        = useRef<AbortController | null>(null)
  /** Last log position shown for the selected range. */
  const logCursorRef    = useRef<DeployLogStreamCursor | null>(null)
  // Refs so async callbacks can read latest values without stale closures
  const isStreamingRef  = useRef(false)
  // Ref to latest startLogStream — breaks the pollOp ↔ startLogStream circular dep
  const startLogStreamRef = useRef<((rangeId: string) => void) | null>(null)

  // Keep the ref in sync so async closures always read the latest value
  useEffect(() => { isStreamingRef.current = isStreaming }, [isStreaming])

  // Ref for tracking activeOp transitions — declared here, effect added below
  // (after refreshRangeStatus is defined) to avoid "used before declaration" errors.
  const prevActiveOpRef = useRef(activeOp)
  const activeOpRef = useRef(activeOp)
  const lastOpErrorToastIdRef = useRef<string | null>(null)

  useEffect(() => { activeOpRef.current = activeOp }, [activeOp])

  // ── Derived state ─────────────────────────────────────────────────────────
  const rangeState   = status?.rangeState ?? ""
  const isDeploying  = rangeState === "DEPLOYING" || rangeState === "WAITING"
  const isEnabled    = status?.testingEnabled ?? false
  const opInProgress = !!activeOp && (activeOp.status === "pending" || activeOp.status === "running")
  const testingToggleInProgress =
    toggling ||
    (opInProgress &&
      !!activeOp &&
      (activeOp.opType === "testing_start" || activeOp.opType === "testing_stop"))
  // True while we should lock the button and show progress UI
  const isInProgress = toggling || opInProgress || isDeploying || opInitialising

  useEffect(() => {
    setRangeSelectionLocked(testingToggleInProgress)
    return () => setRangeSelectionLocked(false)
  }, [testingToggleInProgress, setRangeSelectionLocked])

  // Elapsed-time ticker — updates every second while an op is in-flight so the
  // UI shows "Xm Ys" rather than a static "waiting…" message.
  // Placed here (after opInProgress) to avoid a temporal dead zone error.
  useEffect(() => {
    if (!opInProgress || !activeOp) { setElapsedSec(0); return }
    const startMs = activeOp.startedAt
    const id = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startMs) / 1000))
    }, 1000)
    return () => clearInterval(id)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opInProgress, activeOp?.startedAt])

  const { data: logMarkerEnrichment } = useQuery({
    queryKey: queryKeys.rangeLogEnrichment(scopeTag, selectedRangeId),
    queryFn: async (): Promise<RangeLogMarkerEnrichment | null> => {
      const rid = selectedRangeId!
      const res = await fetch(`/api/range/log-enrichment?rangeId=${encodeURIComponent(rid)}`, {
        credentials: "include",
        headers: { ...getImpersonationHeaders() },
      })
      if (!res.ok) return null
      return (await res.json()) as RangeLogMarkerEnrichment
    },
    enabled: !!selectedRangeId,
    staleTime: STALE.short,
    refetchInterval: opInProgress || opInitialising ? 4500 : false,
  })

  // ── Fetch helpers ─────────────────────────────────────────────────────────

  // When activeOp clears after a terminal op, refetch in case settleTestingOp was skipped.
  useEffect(() => {
    const prev = prevActiveOpRef.current
    prevActiveOpRef.current = activeOp
    const prevTerminal =
      prev?.status === "completed" || prev?.status === "error"
    if (prev && !activeOp && prevTerminal && selectedRangeId) {
      void refetchTestingPageData(selectedRangeId)
    }
  }, [activeOp, selectedRangeId, refetchTestingPageData])

  /**
   * Poll the server for the current DB op for `rangeId`.
   * The server also runs a Ludus state check and auto-completes the op when the
   * expected outcome is detected.  If the op is still in progress and no stream
   * is running, this function starts (or restarts) the log stream so logs are
   * always visible while an operation is active.
   */
  const pollOp = useCallback(async (rangeId: string) => {
    try {
      const res = await fetch(`/api/range/ops?rangeId=${encodeURIComponent(rangeId)}`, {
        headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
      })
      if (!res.ok) return
      const { op } = await res.json() as { op: typeof activeOp | null }
      // The answer is about a range that is no longer on screen.
      if (selectedRangeIdRef.current !== rangeId) return

      setOpInitialising(false)

      if (!op) {
        if (
          activeOpRef.current?.status === "pending" ||
          activeOpRef.current?.status === "running"
        ) {
          await settleTestingOp(rangeId)
        }
        lastOpErrorToastIdRef.current = null
        return
      }

      setActiveOp(op)

      if (op.status === "error" && lastOpErrorToastIdRef.current !== op.id) {
        lastOpErrorToastIdRef.current = op.id
        toast({
          variant: "destructive",
          title: "Testing operation failed",
          description:
            "Ludus reported an error or the job timed out. Check Range Logs. If controls stay locked, use Unlock UI (shown after ~90s).",
        })
      }

      if (op.status === "completed" || op.status === "error") {
        await settleTestingOp(rangeId)
      } else {
        // Op still in flight — ensure the log stream is running so the user
        // sees live output.  Use the ref to avoid circular useCallback deps.
        if (!isStreamingRef.current) {
          setShowLogs(true)
          startLogStreamRef.current?.(rangeId)
        }
      }
    } catch {
      if (selectedRangeIdRef.current === rangeId) setOpInitialising(false)
      // Non-fatal; next poll will retry
    }
  }, [settleTestingOp, toast])

  // ── Log streaming ─────────────────────────────────────────────────────────

  /** Close the stream without the final poll that a finished stream runs. */
  const stopLogStream = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    isStreamingRef.current = false
    setIsStreaming(false)
  }, [])

  const startLogStream = useCallback((rangeId: string, snapshotStart = false) => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    isStreamingRef.current = true
    setIsStreaming(true)

    // A new action starts after the output that is already there. Reopening the
    // stream for the same operation continues where the last one stopped.
    if (snapshotStart) logCursorRef.current = null

    void followDeployLogStream({
      rangeId,
      snapshotStart,
      cursor: logCursorRef.current,
      signal: ctrl.signal,
      headers: getImpersonationHeaders,
      onLines: (fresh) => setLogLines((prev) => appendStreamLines(prev, fresh)),
      onCursor: (cursor) => { logCursorRef.current = cursor },
    }).then(async (end) => {
      // A newer stream (e.g. a domain added right after a toggle) owns the pane now.
      if (end.kind === "aborted" || abortRef.current !== ctrl) return
      abortRef.current = null
      isStreamingRef.current = false
      setIsStreaming(false)
      if (end.kind === "error") setLogLines((prev) => appendStreamLines(prev, end.message))
      // One final poll updates the DB record. Not after a failure: that poll
      // would reopen the stream at once, in a tight loop. The 3 s poll retries.
      if (end.kind === "done") await pollOp(rangeId)
    })
  }, [pollOp])

  // Keep the ref to startLogStream current so pollOp can call it without a
  // circular useCallback dependency.
  useEffect(() => { startLogStreamRef.current = startLogStream }, [startLogStream])

  // ── Mount / range change ──────────────────────────────────────────────────

  useEffect(() => stopLogStream, [stopLogStream])

  // When selected range changes: reset per-range UI state, then load allowed
  // domains and any active DB op. PB status comes from the bulk status cache.
  useEffect(() => {
    if (!selectedRangeId) return
    setActiveOp(null)
    setLogLines([])
    setShowLogs(false)
    stopLogStream()
    logCursorRef.current = null
    setServerAllowedDomains([])
    lastOpErrorToastIdRef.current = null

    void refreshRangeStatus(selectedRangeId)
    refreshAllowedDomains(selectedRangeId)
    setOpInitialising(true)
    pollOp(selectedRangeId)
  }, [selectedRangeId, refreshRangeStatus, refreshAllowedDomains, pollOp, stopLogStream])

  // When an op is in progress, always show the log panel so the user sees progress.
  useEffect(() => {
    if (opInProgress) setShowLogs(true)
  }, [opInProgress])

  // Poll DB op every 3 s while an operation is in progress.
  // pollOp also drives stream restarts — if the stream terminated while the op
  // is still running (e.g. Ludus hadn't started DEPLOYING yet), the next poll
  // will restart the stream automatically.
  useVisibleInterval(
    () => (selectedRangeId ? pollOp(selectedRangeId) : undefined),
    selectedRangeId && opInProgress ? 3000 : null,
    // The server checks for completion and retries inside this request.
    { runWhenHidden: true },
  )

  // ── Toggle testing mode ───────────────────────────────────────────────────

  const doToggle = async () => {
    if (!selectedRangeId) return
    setToggling(true)
    setShowLogs(true)
    setLogLines([])

    const opType = isEnabled ? "testing_stop" : "testing_start"

    // Start streaming BEFORE the API call — the Ludus PUT request can block
    // for 30 s to 5 min while Proxmox jobs are already running and writing
    // logs.  Starting after the await would miss all of that output.
    // Note: for testing-mode ops, rangeState never enters DEPLOYING, so the
    // stream relies on its warmup window to stay open and collect logs.
    startLogStream(selectedRangeId, true)

    if (opType === "testing_start" && efiStartNoticeRef.current) {
      const { count } = efiStartNoticeRef.current
      toast({
        title: "Enrolling UEFI certificates…",
        description:
          `Enrolling UEFI certificates on ${count} VM${count === 1 ? "" : "s"}, then snapshotting…`,
      })
    }

    // POST to our API route which creates the DB record AND calls Ludus.
    // Using fetch directly so we can inject impersonation headers that apiRequest
    // would add but aren't in the ludusApi helper set.
    const res = await fetch("/api/range/ops", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
      body: JSON.stringify({ rangeId: selectedRangeId, opType }),
    })

    const data = await res.json()

    if (!res.ok) {
      toast({ variant: "destructive", title: "Error", description: data.error || "Unknown error" })
      setShowLogs(false)
      stopLogStream()
      setToggling(false)
      return
    }

    // Enroll may have changed EFI state — drop session so next Start re-probes if needed.
    if (opType === "testing_start") {
      clearSessionEfiStopPreview(selectedRangeId)
    }

    if (selectedRangeIdRef.current === selectedRangeId) setActiveOp(data.op)
    setToggling(false)

    if (data.op?.status === "completed" || data.op?.status === "error") {
      await settleTestingOp(selectedRangeId)
      toast({
        title: data.op.status === "completed"
          ? (isEnabled ? "Testing mode off" : "Testing mode on")
          : "Testing operation failed",
        description: data.op.status === "completed"
          ? "Range state updated."
          : "Check Range Logs for details.",
        variant: data.op.status === "error" ? "destructive" : "default",
      })
      return
    }

    toast({
      title: isEnabled ? "Reverting VMs…" : "Snapshotting VMs…",
      description: "Proxmox is working. The UI will watch for completion automatically.",
    })
    // Stream is already running — no need to start it again here.
  }

  const handleToggle = () => {
    if (isEnabled) {
      efiStartNoticeRef.current = null
      confirm(
        "Stop Testing Mode? All VMs will be reverted to their pre-testing snapshots.",
        doToggle,
      )
      return
    }
    const rangeId = selectedRangeId
    if (!rangeId) return
    const cached = readSessionEfiStopPreview(rangeId)
    const preview = cached ? sessionPreviewToNotice(cached) : null
    if (preview?.notice && preview.count > 0) {
      efiStartNoticeRef.current = { notice: preview.notice, count: preview.count }
    } else {
      efiStartNoticeRef.current = null
    }
    const base =
      "Start Testing Mode? All VMs will be snapshotted and internet access will be blocked."
    const body = preview?.notice
      ? `${base}\n\n${preview.notice}`
      : preview
        ? base
        : `${base}\n\nVMs missing the 2023 UEFI certificate power off briefly before the snapshot.`
    confirm(body, doToggle)
  }

  const handleDismissStuckTestingOp = () => {
    const rangeId = selectedRangeIdRef.current ?? selectedRangeId
    if (!rangeId) return
    confirm(
      "Clear the in-progress lock for this range? Ludus may still revert VMs in the background. Check Range Logs. You can try Stop Testing again afterward.",
      async () => {
        try {
          const res = await fetch("/api/range/ops", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
            body: JSON.stringify({ rangeId, dismissStuckOp: true }),
          })
          const data = (await res.json().catch(() => ({}))) as { error?: string; dismissed?: boolean }
          if (!res.ok) {
            toast({
              variant: "destructive",
              title: "Could not clear op",
              description: data.error ?? `HTTP ${res.status}`,
            })
            return
          }
          setActiveOp(null)
          setToggling(false)
          setOpInitialising(false)
          lastOpErrorToastIdRef.current = null
          await Promise.all([pollOp(rangeId), refetchTestingPageData(rangeId)])
          await refreshAllRangeStatusDots()
          toast({
            title: "UI unlocked",
            description:
              data.dismissed === true
                ? "Stale op cleared. If testing is still on in Ludus, use Stop Testing again or inspect Range Logs."
                : "No active op was recorded.",
          })
        } catch {
          toast({ variant: "destructive", title: "Network error", description: "Could not reach the server." })
        }
      },
    )
  }

  // ── Domain / IP helpers ───────────────────────────────────────────────────
  //
  // The Ludus API stores a single unified "allowedDomains" list in PocketBase.
  // Entries look like "domain.com (1.2.3.4)" (domain + resolved IP) or just
  // "8.8.8.8" (bare IP). There is no separate allowedIPs field in the API.
  //
  // Allow:  POST /testing/allow  { domains: [...] }  or  { ips: [...] }
  // Deny:   POST /testing/deny   { domains: [...] }  or  { ips: [...] }
  //
  // Wildcards (*.example.com) are NOT supported — Ludus does a real DNS lookup.
  // CIDR notation (1.2.3.0/24) is NOT supported — only exact IPs are accepted.
  // parseEntry() is defined at module level above the component.

  const [newEntry, setNewEntry] = useState("")
  const [addingEntry, setAddingEntry] = useState(false)
  // Tracks which entry is currently being removed so we can show inline loading
  const [removingEntry, setRemovingEntry] = useState<string | null>(null)

  const doAllow = async () => {
    const val = newEntry.trim()
    if (!val || !selectedRangeId) return
    setAddingEntry(true)
    const rangeId = selectedRangeIdRef.current ?? selectedRangeId

    // Show the log panel immediately so the user sees activity while Ludus
    // resolves the domain IP and applies the firewall rule (can take 1-2 min).
    // snapshotStart=true skips pre-existing deployment logs so the panel only
    // shows output written after this allow operation begins.
    setShowLogs(true)
    setLogLines([])
    startLogStream(rangeId, true)

    // Write to our DB FIRST so the pending state is durable even if the
    // browser is closed or Ludus is slow.
    const saved = await postPendingAllow(rangeId, val, "add", getImpersonationHeaders())
    if (saved && selectedRangeIdRef.current === rangeId) {
      setPendingAdds((prev: string[]) => prev.includes(val) ? prev : [...prev, val])
      setNewEntry("")
    }

    const isIP = /^\d+\.\d+\.\d+\.\d+$/.test(val)
    const result = isIP
      ? await ludusApi.allowIP(val, selectedRangeId)
      : await ludusApi.allowDomain(val, selectedRangeId)

    type AllowResp = { allowed?: string[]; errors?: { item: string; reason: string }[] }
    const data = result.data as AllowResp | undefined
    const apiErrors = data?.errors?.filter(e => e.reason !== "already allowed")
    const addOk = !result.error && !(apiErrors?.length)

    if (result.error) {
      if (
        !tryToastLudusSlowHttpError({
          toast,
          error: result.error,
          slowTitle: "Slow response from Ludus",
        })
      ) {
        toast({ variant: "destructive", title: "Error", description: result.error })
      }
    } else if (apiErrors?.length) {
      toast({
        variant: "destructive",
        title: `Could not allow ${isIP ? "IP" : "domain"}`,
        description: apiErrors.map(e => `${e.item}: ${e.reason}`).join("; "),
      })
    } else {
      toast({ title: `${isIP ? "IP" : "Domain"} allowed` })
    }
    setAddingEntry(false)
    const impHeaders = getImpersonationHeaders()
    // Persist activity + refetch list before domain/pending refresh — that refresh
    // can throw or hang; logging after it meant add rows never appeared.
    try {
      await postTestingAllowlistActivity(rangeId, "testing_allow_add", val, addOk, impHeaders)
    } catch (err) {
      console.warn("[testing] postTestingAllowlistActivity (add):", (err as Error).message)
    }
    try {
      await queryClient.invalidateQueries({ queryKey: queryKeys.rangeLogEnrichment(scopeTag, rangeId) })
    } catch (err) {
      console.warn("[testing] invalidateQueries (add):", (err as Error).message)
    }

    const [freshDomains, freshPending] = await Promise.all([
      fetchAllowedDomains(rangeId, impHeaders),
      fetchPendingAllows(rangeId, impHeaders),
    ])
    if (selectedRangeIdRef.current === rangeId) {
      setServerAllowedDomains(freshDomains)
      setPendingAdds(freshPending.adds)
      setPendingRemoves(freshPending.removes)
      await reconcilePending(rangeId, freshDomains, freshPending.adds, freshPending.removes)
    }
  }

  const handleAllow = () => {
    const val = newEntry.trim()
    if (!val) return
    const isIP = /^\d+\.\d+\.\d+\.\d+$/.test(val)
    confirm(
      `Allow ${isIP ? "IP" : "domain"} "${val}"? This will add a firewall rule permitting outbound traffic.`,
      doAllow,
      CONFIRM_SCOPE_TESTING_ALLOWLIST,
    )
  }

  const doDenyEntry = async (entry: string) => {
    if (!selectedRangeId) return
    setRemovingEntry(entry)
    const { type, raw } = parseEntry(entry)
    const rangeId = selectedRangeIdRef.current ?? selectedRangeId

    // Show the log panel immediately so the user sees Ludus applying the
    // firewall rule removal. snapshotStart=true skips pre-existing logs.
    setShowLogs(true)
    setLogLines([])
    startLogStream(rangeId, true)

    // Write to our DB FIRST so the pending state is durable
    const saved = await postPendingAllow(rangeId, raw, "remove", getImpersonationHeaders())
    if (saved && selectedRangeIdRef.current === rangeId) {
      setPendingRemoves((prev: string[]) => prev.includes(raw) ? prev : [...prev, raw])
    }

    const result = type === "ip"
      ? await ludusApi.denyIP(raw, selectedRangeId)
      : await ludusApi.denyDomain(raw, selectedRangeId)

    type DenyResp = { denied?: string[]; errors?: { item: string; reason: string }[] }
    const data = result.data as DenyResp | undefined
    const apiErrors = data?.errors
    const removeOk = !result.error && !(apiErrors?.length)

    if (result.error) {
      if (
        !tryToastLudusSlowHttpError({
          toast,
          error: result.error,
          slowTitle: "Slow response from Ludus",
        })
      ) {
        toast({ variant: "destructive", title: "Error", description: result.error })
      }
    } else if (apiErrors?.length) {
      toast({
        variant: "destructive",
        title: "Could not remove rule",
        description: apiErrors.map(e => `${e.item}: ${e.reason}`).join("; "),
      })
    } else {
      toast({ title: "Rule removed" })
    }
    setRemovingEntry(null)
    const impHeaders = getImpersonationHeaders()
    try {
      await postTestingAllowlistActivity(
        rangeId,
        "testing_allow_remove",
        parseEntry(entry).display,
        removeOk,
        impHeaders,
      )
    } catch (err) {
      console.warn("[testing] postTestingAllowlistActivity (remove):", (err as Error).message)
    }
    try {
      await queryClient.invalidateQueries({ queryKey: queryKeys.rangeLogEnrichment(scopeTag, rangeId) })
    } catch (err) {
      console.warn("[testing] invalidateQueries (remove):", (err as Error).message)
    }

    const [freshDomains, freshPending] = await Promise.all([
      fetchAllowedDomains(rangeId, impHeaders),
      fetchPendingAllows(rangeId, impHeaders),
    ])
    if (selectedRangeIdRef.current === rangeId) {
      setServerAllowedDomains(freshDomains)
      setPendingAdds(freshPending.adds)
      setPendingRemoves(freshPending.removes)
      await reconcilePending(rangeId, freshDomains, freshPending.adds, freshPending.removes)
    }
  }

  const handleDenyEntry = (entry: string) =>
    confirm(
      `Remove allow-rule for "${parseEntry(entry).raw}"?`,
      () => doDenyEntry(entry),
      CONFIRM_SCOPE_TESTING_ALLOWLIST,
    )

  // ── Derived UI labels ─────────────────────────────────────────────────────

  const selectedRange = contextRanges.find((r) => r.rangeID === selectedRangeId)

  // PocketBase testingEnabled is authoritative for start vs stop UI (not DB opType).
  const progressLabel =
    opInitialising && !opInProgress && !isDeploying && !toggling ? "Checking…"
    : isDeploying   ? "Processing…"
    : isInProgress  ? (isEnabled ? "Stopping…" : "Starting…")
    : ""

  const statusBadgeExtra: { label: string; variant: "info" | "secondary" } | null =
    isDeploying          ? { label: "PROCESSING", variant: "info" }
    : opInitialising     ? { label: "CHECKING",   variant: "secondary" }
    : opInProgress       ? { label: "QUEUED",     variant: "secondary" }
    : null

  const opStatusLabel: RangeOpStatus | null = activeOp?.status ?? null

  return (
    <div className="w-full max-w-7xl 2xl:max-w-[min(90rem,96vw)] mx-auto space-y-6 px-1 sm:px-0">
      {/* Range selector — shown when user has multiple ranges */}
      {rangesLoading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading ranges…
        </div>
      ) : contextRanges.length > 1 && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {contextRanges.map((r) => {
              const isSelected = r.rangeID === selectedRangeId
              const rangeSwitchBlocked = testingToggleInProgress && !isSelected
              const dotEntry = statusByRangeId[r.rangeID]
              const showTestingDot = dotEntry?.testingEnabled === true
              const showDeployingDot =
                dotEntry?.rangeState === "DEPLOYING" || dotEntry?.rangeState === "WAITING"
              return (
                <button
                  key={r.rangeID}
                  type="button"
                  disabled={rangeSwitchBlocked}
                  onClick={() => selectRange(r.rangeID)}
                  title={
                    rangeSwitchBlocked
                      ? "Testing start/stop in progress — wait before switching ranges"
                      : undefined
                  }
                  className={cn(
                    "flex items-center gap-2 px-3 py-1.5 rounded-full border text-sm font-mono transition-colors",
                    rangeSwitchBlocked && "cursor-not-allowed opacity-50",
                    isSelected
                      ? "border-primary/60 bg-primary/10 text-primary"
                      : "border-border text-muted-foreground hover:border-primary/30 hover:text-foreground",
                    rangeSwitchBlocked && !isSelected && "hover:border-border hover:text-muted-foreground",
                  )}
                >
                <Server className="h-3.5 w-3.5" />
                {r.rangeID}
                {showTestingDot && (
                  <span className="inline-block h-2 w-2 rounded-full bg-status-warning" title="Testing enabled" />
                )}
                {showDeployingDot && (
                  <span className="inline-block h-2 w-2 rounded-full bg-blue-400 animate-pulse" title="Deploying" />
                )}
              </button>
            )
          })}
          </div>
          {testingToggleInProgress && (
            <p className="text-xs text-muted-foreground">
              Testing start/stop in progress — range selection is locked until it finishes.
            </p>
          )}
        </div>
      )}

      {!selectedRangeId && !rangesLoading && (
        <Alert><AlertDescription>No ranges found. Deploy a range first.</AlertDescription></Alert>
      )}

      {selectedRangeId && (
        <>
          {/* ── Status card ── */}
          <Card className={cn(
            "border-2 transition-colors",
            isInProgress ? "border-blue-500/50" : isEnabled ? "border-yellow-500/50" : "border-border",
          )}>
            <CardContent className="pt-6">
              <div className="flex items-center justify-between flex-wrap gap-4">
                {/* Icon */}
                <div className="flex items-center gap-3">
                  <div className={cn(
                    "h-10 w-10 rounded-full flex items-center justify-center flex-shrink-0",
                    isInProgress ? "bg-blue-500/20" : isEnabled ? "bg-status-warning/20" : "bg-muted"
                  )}>
                    {isInProgress
                      ? <Activity className="h-5 w-5 text-status-info animate-pulse" />
                      : isEnabled
                      ? <Shield  className="h-5 w-5 text-status-warning" />
                      : <ShieldOff className="h-5 w-5 text-muted-foreground" />
                    }
                  </div>
                  <div>
                    <p className="font-semibold text-sm">
                      Testing Mode
                      {selectedRange && contextRanges.length > 1 && (
                        <span className="ml-2 font-mono text-xs text-muted-foreground font-normal">
                          ({selectedRange.rangeID})
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {isDeploying
                        ? "Range is actively processing — VMs are being snapshotted or reverted"
                        : opInProgress
                        ? (() => {
                            const m = Math.floor(elapsedSec / 60)
                            const s = elapsedSec % 60
                            const elapsed = m > 0 ? `${m}m ${s}s` : `${s}s`
                            const verb = isEnabled ? "Reverting" : "Snapshotting"
                            return `${verb} VMs on Proxmox — watching for completion… (${elapsed})`
                          })()
                        : isEnabled
                        ? "VMs are snapshotted and internet access is blocked"
                        : "VMs have normal internet access"}
                    </p>
                  </div>
                </div>

                {/* Badges */}
                <div className="flex items-center gap-2 flex-shrink-0">
                  {statusBadgeExtra && (
                    <Badge variant={statusBadgeExtra.variant} className="animate-pulse gap-1">
                      {statusBadgeExtra.variant === "secondary" && <Clock className="h-3 w-3" />}
                      {statusBadgeExtra.label}
                    </Badge>
                  )}
                  <Badge variant={isInProgress ? "secondary" : isEnabled ? "warning" : "secondary"}>
                    {statusLoading ? "…" : isEnabled ? "ENABLED" : "DISABLED"}
                  </Badge>
                </div>
              </div>

              {/* Action buttons */}
              <div className="flex gap-3 mt-4">
                <Button
                  onClick={handleToggle}
                  disabled={
                    isInProgress ||
                    statusLoading ||
                    !!pendingAction ||
                    hasPendingOps ||
                    addingEntry ||
                    !!removingEntry
                  }
                  variant={isEnabled ? "destructive" : "default"}
                  className="min-w-52"
                >
                  {isInProgress ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : isEnabled ? (
                    <ShieldOff className="h-4 w-4" />
                  ) : (
                    <Camera className="h-4 w-4" />
                  )}
                  {isInProgress
                    ? progressLabel
                    : isEnabled
                    ? "Stop Testing (Revert VMs)"
                    : "Start Testing (Snapshot VMs)"}
                </Button>
                <Button variant="ghost" onClick={() => selectedRangeId && refreshRangeStatus(selectedRangeId)} disabled={statusLoading} title="Refresh">
                  <RefreshCw className={cn("h-4 w-4", statusLoading && "animate-spin")} />
                </Button>
              </div>

              <ConfirmBar
                pending={pendingAction}
                onConfirm={commitConfirm}
                onCancel={cancelConfirm}
                className="mt-4"
              />

              {/* Contextual alerts */}
              {isDeploying && (
                <Alert className="mt-4 border-blue-500/30 bg-blue-500/5">
                  <Activity className="h-4 w-4 text-status-info" />
                  <AlertDescription className="text-xs">
                    Range is actively processing. Logs are streaming below — or visit{" "}
                    <Link href="/logs" className="text-primary underline">Range Logs</Link> for the full history.
                  </AlertDescription>
                </Alert>
              )}
              {opInProgress && (
                <Alert className="mt-4 border-blue-500/20 bg-blue-500/5">
                  <Clock className="h-4 w-4 text-status-info" />
                  <AlertDescription className="text-xs space-y-3">
                    <p>
                      {isEnabled ? "Stop Testing" : "Start Testing"} is in progress.{" "}
                      {isDeploying
                        ? "Range is actively processing — logs are streaming below."
                        : "Waiting for Ludus to begin processing. Logs will appear automatically."}
                    </p>
                    {elapsedSec >= STUCK_TESTING_OP_UI_UNLOCK_SEC && (
                      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-blue-500/15">
                        <Button type="button" size="sm" variant="outline" className="gap-1.5 h-8" onClick={handleDismissStuckTestingOp}>
                          <Unlock className="h-3.5 w-3.5" />
                          Unlock UI
                        </Button>
                        <span className="text-[10px] text-muted-foreground max-w-[min(100%,22rem)]">
                          Clears only the app&apos;s stuck in-progress flag. Ludus may still be working — verify in Range Logs.
                        </span>
                      </div>
                    )}
                  </AlertDescription>
                </Alert>
              )}
              {opStatusLabel === "completed" && (
                <Alert className="mt-4 border-status-success/30 bg-green-500/5">
                  <Activity className="h-4 w-4 text-status-success" />
                  <AlertDescription className="text-xs">
                    Operation completed successfully.
                  </AlertDescription>
                </Alert>
              )}
              {opStatusLabel === "error" && (
                <Alert className="mt-4" variant="destructive">
                  <AlertDescription className="text-xs">
                    Operation encountered an error. Check Range Logs for details.
                  </AlertDescription>
                </Alert>
              )}
              {!isInProgress && isEnabled && opStatusLabel !== "completed" && (
                <Alert variant="warning" className="mt-4">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription className="text-xs">
                    Testing mode is active. All VMs have been snapshotted and outbound internet
                    access is blocked except for explicitly allowed domains/IPs below.
                  </AlertDescription>
                </Alert>
              )}
            </CardContent>
          </Card>

          {/* ── Log panel ── */}
          {showLogs && (
            <Card className="border-blue-500/20">
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-sm flex items-center gap-2">
                    <ScrollText className={cn(
                      "h-4 w-4",
                      isStreaming ? "text-status-success animate-pulse" : "text-muted-foreground"
                    )} />
                    Range Activity
                    {isStreaming && <Badge variant="success" className="text-xs">Live</Badge>}
                    {!isStreaming && opInProgress && (
                      <Badge variant="secondary" className="text-xs gap-1">
                        <Clock className="h-3 w-3" />Waiting
                      </Badge>
                    )}
                    {!isStreaming && !opInProgress && logLines.length > 0 && (
                      <Badge variant="secondary" className="text-xs">Done</Badge>
                    )}
                  </CardTitle>
                  <div className="flex items-center gap-2">
                    {!isStreaming && isDeploying && (
                      <Button size="sm" variant="outline" onClick={() => selectedRangeId && startLogStream(selectedRangeId)} className="gap-1.5 text-xs h-7">
                        <Activity className="h-3 w-3" />Reconnect
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setShowLogs(false)} className="text-xs h-7 text-muted-foreground">Hide</Button>
                    <Link href="/logs">
                      <Button size="sm" variant="ghost" className="text-xs h-7 text-primary">Full Logs →</Button>
                    </Link>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="pt-0">
                {(isInProgress || isStreaming || addingEntry || !!removingEntry) && logLines.length === 0 && (
                  <div className="flex flex-col gap-2 py-5 px-2">
                    <div className="flex items-center gap-2 text-sm text-status-info">
                      <Loader2 className="h-4 w-4 animate-spin flex-shrink-0" />
                      <span className="font-medium">
                        {addingEntry
                          ? "Applying allow rule…"
                          : removingEntry
                          ? "Removing allow rule…"
                          : isEnabled
                          ? "Stopping Testing Mode…"
                          : "Starting Testing Mode…"}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground ml-6">
                      {isStreaming
                        ? "Connected — waiting for Ludus to begin. Logs will appear here automatically."
                        : "Connecting to log stream…"}
                    </p>
                  </div>
                )}
                {logLines.length > 0 && (
                  <LogViewerCompound.Root
                    lines={logLines}
                    maxHeight="320px"
                    onClear={isStreaming ? undefined : () => setLogLines([])}
                  >
                    <LogViewerCompound.Toolbar />
                    <LogViewerCompound.Search />
                    <LogViewerCompound.Body />
                  </LogViewerCompound.Root>
                )}
              </CardContent>
            </Card>
          )}

          {/* Show logs button when panel hidden but op in progress */}
          {!showLogs && isInProgress && (
            <Button
              variant="outline"
              className="w-full border-dashed border-status-info/40 text-status-info hover:bg-blue-500/5"
              onClick={() => {
                setShowLogs(true)
                if (!isStreaming && isDeploying && selectedRangeId) startLogStream(selectedRangeId)
              }}
            >
              <Activity className="h-4 w-4 animate-pulse" />
              Range operation in progress — show logs
            </Button>
          )}

          {/* ── Allowed Domains & IPs ── */}
          {/* Ludus uses a single "allowedDomains" list for both domains and bare IPs.
              Entries returned by the API look like "domain.com (1.2.3.4)" or "8.8.8.8". */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm flex items-center gap-2">
                <Globe className="h-4 w-4 text-status-info" />
                Allowed Domains &amp; IPs
                {displayedAllowed.length > 0 && (
                  <Badge variant="secondary">{displayedAllowed.length}</Badge>
                )}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <ConfirmBar
                pending={pendingAction}
                scope={CONFIRM_SCOPE_TESTING_ALLOWLIST}
                onConfirm={commitConfirm}
                onCancel={cancelConfirm}
              />
              <div className="flex gap-2">
                <Input
                  placeholder="example.com or 1.2.3.4  (no wildcards or CIDR)"
                  value={newEntry}
                  onChange={(e) => setNewEntry(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleAllow()}
                  className="font-mono text-sm"
                  disabled={!isEnabled || isInProgress || !!removingEntry || hasPendingOps || !!pendingAction}
                />
                <Button
                  onClick={handleAllow}
                  disabled={!isEnabled || isInProgress || addingEntry || !!removingEntry || hasPendingOps || !newEntry.trim() || !!pendingAction}
                  size="sm"
                >
                  {addingEntry
                    ? <Loader2 className="h-4 w-4 animate-spin" />
                    : <Plus className="h-4 w-4" />}
                  Allow
                </Button>
              </div>

              {hasPendingOps && (
                <div className="flex items-center gap-2 text-xs text-status-warning/90">
                  <Loader2 className="h-3 w-3 animate-spin flex-shrink-0" />
                  <span>
                    {pendingAdds.length > 0 && pendingRemoves.length > 0
                      ? "Adding and removing rules — checking for confirmation…"
                      : pendingAdds.length > 0
                        ? `Adding ${pendingAdds.join(", ")} — waiting for Ludus to confirm…`
                        : `Removing ${pendingRemoves.join(", ")} — waiting for Ludus to confirm…`}
                  </span>
                </div>
              )}

              {(!isEnabled || isInProgress) && !hasPendingOps && (
                <p className="text-xs text-muted-foreground">
                  {isInProgress
                    ? "Wait for the operation to complete before managing allow rules."
                    : "Enable testing mode to manage allowed domains and IPs."}
                </p>
              )}

              {isEnabled && !isInProgress && !hasPendingOps && (
                <p className="text-xs text-muted-foreground">
                  A domain or one IP. No wildcards or CIDR.
                </p>
              )}

              {displayedAllowed.length === 0 ? (
                <p className="text-xs text-muted-foreground py-2">No domains or IPs allowed</p>
              ) : (
                <div className="space-y-1">
                  {displayedAllowed.map((entry) => {
                    const parsed       = parseEntry(entry)
                    const isRemoving   = removingEntry === entry
                    const isPendingAdd = pendingAdds.includes(parsed.raw)
                    const isPendingRm  = pendingRemoves.includes(parsed.raw)
                    return (
                      <div
                        key={entry}
                        className={cn(
                          "flex items-center justify-between py-1.5 px-3 rounded-md border transition-opacity",
                          (isRemoving || isPendingRm)
                            ? "bg-muted/30 border-border/50 opacity-50"
                            : isPendingAdd
                              ? "bg-amber-950/30 border-status-warning/30"
                              : "bg-muted/50 border-border",
                        )}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {parsed.type === "ip"
                            ? <Network className="h-3 w-3 text-primary flex-shrink-0" />
                            : <Globe   className="h-3 w-3 text-status-info  flex-shrink-0" />}
                          <code className="text-xs font-mono truncate">{parsed.display}</code>
                          {isPendingAdd && !isRemoving && (
                            <span className="flex items-center gap-1 text-xs text-status-warning/80 italic flex-shrink-0">
                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                              pending
                            </span>
                          )}
                          {(isRemoving || isPendingRm) && (
                            <span className="text-xs text-muted-foreground italic flex-shrink-0">removing…</span>
                          )}
                        </div>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          onClick={() => handleDenyEntry(entry)}
                          disabled={isInProgress || !!removingEntry || isPendingAdd || isPendingRm}
                        >
                          {(isRemoving || isPendingRm)
                            ? <Loader2 className="h-3 w-3 animate-spin" />
                            : <Trash2  className="h-3 w-3 text-status-error" />}
                        </Button>
                      </div>
                    )
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          {selectedRangeId && (
            <TestingModeMarkersCard key={selectedRangeId ?? "none"} events={logMarkerEnrichment?.testingEvents ?? []} />
          )}
        </>
      )}
    </div>
  )
}
