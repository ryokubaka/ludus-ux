"use client"

import { useState, useEffect, useRef, useCallback } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { queryKeys } from "@/lib/ui/query-keys"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { useScopeGeneration } from "@/hooks/use-scope-generation"
import { STALE } from "@/lib/ui/query-client"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { LogViewer, LogViewerCompound } from "@/components/range/log-viewer"
import { PaginatedLogHistoryList } from "@/components/range/log-history-list"
import { useDeployHistoryLog } from "@/components/range/use-deploy-history-log"
import { VmOperationLogList } from "@/components/range/vm-operation-log-list"
import { Activity, RefreshCw, Trash2, Download, History, ArrowLeft, ShieldAlert } from "lucide-react"
import { ludusApi, getImpersonationHeaders, getVmOperationLog } from "@/lib/ui/api"
import {
  correlateHistoryEntries,
  aggregateDeployStatuses,
} from "@/lib/goad/goad-deploy-history-correlation"
import { useRange } from "@/lib/range/range-context"
import { useToast } from "@/hooks/use-toast"
import { cn, extractArray } from "@/lib/core/utils"
import { followDeployLogStream } from "@/lib/logs/deploy-log-follow"
import { fetchGoadTasksForInstance } from "@/lib/goad/goad-task-lines"
import { appendStreamLines, MAX_STREAM_LOG_LINES } from "@/lib/logs/log-buffer"
import type { LogHistoryEntry } from "@/lib/core/types"
import type { RangeLogMarkerEnrichment } from "@/lib/logs/range-log-marker-types"

/** Remounts for a new effective user, so nothing the last one loaded or typed stays on screen. */
export function LogsPageClient() {
  const { id } = useScopeGeneration()
  return <LogsPage key={id} />
}

function LogsPage() {
  const { toast } = useToast()
  const queryClient = useQueryClient()
  const { selectedRangeId, loading: rangesLoading, ranges } = useRange()
  const scopeTag = useEffectiveScopeTag()
  const [lines, setLines] = useState<string[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [rangeState, setRangeState] = useState<string>("")
  const [loading, setLoading] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  /** Bumps on every load and stream start, so a late response for another range is dropped. */
  const loadGenRef = useRef(0)

  const rangeSelectionReady =
    !rangesLoading && (ranges.length === 0 || selectedRangeId !== null)

  const { data: historyEntries = [], isLoading: historyListLoading, isFetching: historyRefreshing } = useQuery({
    queryKey: queryKeys.rangeLogHistory(scopeTag, selectedRangeId),
    queryFn: async () => {
      const result = await ludusApi.getRangeLogHistory(selectedRangeId ?? undefined)
      return extractArray<LogHistoryEntry>(result.data as unknown)
    },
    staleTime: STALE.short,
    enabled: !!selectedRangeId,
  })

  const { data: goadInstanceForRange = null } = useQuery({
    queryKey: queryKeys.goadInstanceForRange(scopeTag, selectedRangeId ?? ""),
    queryFn: async () => {
      if (!selectedRangeId) return null
      const res = await fetch(`/api/goad/by-range?rangeId=${encodeURIComponent(selectedRangeId)}`)
      if (!res.ok) throw new Error(`GOAD lookup failed (${res.status})`)
      const data = (await res.json()) as { instanceId?: string | null }
      return data.instanceId && typeof data.instanceId === "string" ? data.instanceId : null
    },
    enabled: !!selectedRangeId,
    staleTime: STALE.short,
  })

  const { data: goadTasksForRange, isLoading: goadTasksListLoading } = useQuery({
    queryKey: queryKeys.goadTasksForInstance(scopeTag, goadInstanceForRange ?? ""),
    queryFn: () => fetchGoadTasksForInstance(goadInstanceForRange!, getImpersonationHeaders()),
    enabled: !!goadInstanceForRange,
    staleTime: STALE.short,
  })

  const { data: logMarkerEnrichment = null } = useQuery({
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
  })

  // ── VM operation audit log (destroy_vm / remove_extension) ───────────────
  const {
    data: vmOperationEntries = [],
    isLoading: vmOperationLoading,
    isFetching: vmOperationRefreshing,
  } = useQuery({
    queryKey: queryKeys.vmOperationLog(scopeTag, selectedRangeId),
    queryFn: async () => {
      const res = await getVmOperationLog({ rangeId: selectedRangeId ?? undefined })
      return res.entries
    },
    enabled: !!selectedRangeId,
    staleTime: STALE.short,
  })

  const {
    selectedId: selectedLogId,
    lines: historyLines,
    loading: historyLoading,
    select: handleSelectLog,
    clear: clearHistorySelection,
  } = useDeployHistoryLog(selectedRangeId, historyEntries, goadTasksForRange)

  // Refresh VM operation list when any page writes a new audit row
  // (Dashboard per-VM destroy, GOAD remove-extension, this-page destroy, ...).
  useEffect(() => {
    const handler = () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.vmOperationLog(scopeTag, selectedRangeId) })
    window.addEventListener("vm-operation-log-updated", handler)
    return () => window.removeEventListener("vm-operation-log-updated", handler)
  }, [queryClient, scopeTag, selectedRangeId])

  // ── Live streaming (existing) ─────────────────────────────────────────────

  const loadLogs = useCallback(async () => {
    const request = ++loadGenRef.current
    if (!selectedRangeId) {
      setLines([])
      setRangeState("")
      setLoading(false)
      return
    }
    setLoading(true)
    const [logResult, rangeResult] = await Promise.all([
      ludusApi.getRangeLogs(selectedRangeId),
      ludusApi.getRangeStatus(selectedRangeId),
    ])
    if (loadGenRef.current !== request) return
    if (logResult.data) {
      const text = logResult.data.result || ""
      const all = text.split("\n").filter((l) => l.trim())
      setLines(all.slice(-MAX_STREAM_LOG_LINES))
    } else if (logResult.error) {
      toast({ variant: "destructive", title: "Failed to load logs", description: logResult.error })
    }
    if (rangeResult.data) setRangeState(rangeResult.data.rangeState)
    setLoading(false)
  }, [toast, selectedRangeId])

  const startStreaming = useCallback(() => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    loadGenRef.current++
    setLoading(false)
    setLines([])
    setIsStreaming(true)

    // No impersonation header: the server reads that from the session cookie.
    void followDeployLogStream({
      rangeId: selectedRangeId ?? undefined,
      snapshotStart: false,
      signal: ctrl.signal,
      onState: setRangeState,
      onLines: (fresh) => setLines((prev) => appendStreamLines(prev, fresh)),
    }).then((end) => {
      if (end.kind === "aborted" || abortRef.current !== ctrl) return
      // The Refresh button is enabled again.
      setIsStreaming(false)
      if (end.kind === "error") setLines((prev) => appendStreamLines(prev, end.message))
      if (end.kind !== "done") return
      setRangeState(end.state)
      void loadLogs()
      void queryClient.invalidateQueries({ queryKey: queryKeys.rangeLogHistory(scopeTag, selectedRangeId) })
    })
  }, [loadLogs, selectedRangeId, queryClient, scopeTag])

  const clearLogs = useCallback(() => setLines([]), [])

  const downloadLogs = useCallback(() => {
    const content = lines.join("\n")
    const blob = new Blob([content], { type: "text/plain" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `ludus-logs-${new Date().toISOString().slice(0, 19)}.log`
    a.click()
    URL.revokeObjectURL(url)
  }, [lines])

  useEffect(() => {
    if (!rangeSelectionReady) return
    startStreaming()
    return () => abortRef.current?.abort()
  }, [rangeSelectionReady, startStreaming])

  const isDeploying = rangeState === "DEPLOYING" || rangeState === "WAITING"

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col gap-4",
        selectedLogId ? "overflow-hidden" : "overflow-y-auto",
      )}
    >
      {/* Live / current deploy logs — hidden while a history entry fills the page */}
      {!selectedLogId && (
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <Activity className={cn("h-4 w-4", isStreaming ? "text-status-success animate-pulse" : "text-primary")} />
              Range Logs
              {isStreaming && <Badge variant="success" className="text-xs">Live</Badge>}
              {isDeploying && !isStreaming && (
                <Badge variant="warning" className="text-xs">Deploying</Badge>
              )}
            </CardTitle>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={loadLogs} disabled={loading || isStreaming} className="gap-1.5">
                <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
                Refresh
              </Button>
              <Button size="sm" variant="ghost" onClick={downloadLogs} disabled={!lines.length} title="Download">
                <Download className="h-3.5 w-3.5" />
              </Button>
              <Button size="sm" variant="ghost" onClick={clearLogs} disabled={!lines.length} title="Clear">
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="text-xs text-muted-foreground mb-3 flex items-center gap-4">
            <span>{lines.length} lines</span>
            {rangeState && (
              <span>Range: <code className="font-mono">{rangeState}</code></span>
            )}
            {isStreaming && (
              <span className="flex items-center gap-1 text-status-success">
                <span className="inline-block h-1.5 w-1.5 rounded-full bg-status-success animate-pulse" />
                Live — auto-stops when deployment completes
              </span>
            )}
          </div>
          <LogViewerCompound.Root
            lines={lines}
            live={isStreaming}
            maxHeight="calc(100vh - 560px)"
          >
            <LogViewerCompound.Toolbar />
            <LogViewerCompound.Search />
            <LogViewerCompound.Body />
          </LogViewerCompound.Root>
        </CardContent>
      </Card>
      )}

      {/* Deploy History */}
      <Card className={cn(selectedLogId && "flex min-h-0 flex-1 flex-col overflow-hidden")}>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <History className="h-4 w-4 text-primary" />
            Deploy History
            {historyEntries.length > 0 && (
              <Badge variant="secondary" className="text-xs">{historyEntries.length}</Badge>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className={cn(selectedLogId && "flex min-h-0 flex-1 flex-col overflow-hidden")}>
          {selectedLogId ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" onClick={clearHistorySelection} className="gap-1.5">
                  <ArrowLeft className="h-3.5 w-3.5" />
                  Back to list
                </Button>
                {(() => {
                  const row = correlateHistoryEntries(historyEntries, goadTasksForRange ?? []).find(
                    (c) =>
                      c.deployEntry?.id === selectedLogId ||
                      c.mergedBatchDeploys?.some((d) => d.id === selectedLogId),
                  )
                  const st =
                    row?.mergedBatchDeploys?.length && row.mergedBatchDeploys.length > 0
                      ? aggregateDeployStatuses(row.mergedBatchDeploys)
                      : historyEntries.find((e) => e.id === selectedLogId)?.status
                  if (!st) return null
                  const t = st.toLowerCase()
                  return (
                    <Badge
                      variant={
                        t === "success" ? "success" : t === "running" || t === "waiting" ? "warning" : "destructive"
                      }
                      className="text-xs capitalize"
                    >
                      {st}
                    </Badge>
                  )
                })()}
              </div>
              {historyLoading ? (
                <div className="flex justify-center py-8">
                  <RefreshCw className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : (
                <LogViewer
                  lines={historyLines}
                  autoScroll={false}
                  fillHeight
                  className="min-h-0 w-full flex-1"
                />
              )}
            </div>
          ) : (
            <PaginatedLogHistoryList
              paginationResetKey={selectedRangeId ?? ""}
              allEntries={historyEntries}
              loading={historyListLoading}
              onSelect={handleSelectLog}
              selectedId={selectedLogId}
              enrichment={logMarkerEnrichment ?? undefined}
              goadInstanceId={goadInstanceForRange}
              goadTasks={
                goadInstanceForRange
                  ? goadTasksListLoading
                    ? undefined
                    : (goadTasksForRange ?? [])
                  : undefined
              }
              onRefresh={() => {
                void queryClient.invalidateQueries({ queryKey: queryKeys.rangeLogHistory(scopeTag, selectedRangeId) })
                void queryClient.invalidateQueries({ queryKey: queryKeys.rangeLogEnrichment(scopeTag, selectedRangeId) })
                void queryClient.invalidateQueries({ queryKey: [...queryKeys.goadTasks(), scopeTag], exact: false })
              }}
              refreshing={historyRefreshing || (!!goadInstanceForRange && goadTasksListLoading)}
              emptyMessage="No deploy history for this range"
            />
          )}
        </CardContent>
      </Card>

      {/* VM Operations — LUX-local audit log for per-VM destroys and GOAD
          extension removals (writes happen from Dashboard / GOAD pages; this is
          read-only). Scoped to the currently selected range; non-admins only
          see their own rows. */}
      {!selectedLogId && (
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-primary" />
            VM Operations
            {vmOperationEntries.length > 0 && (
              <Badge variant="secondary" className="text-xs">{vmOperationEntries.length}</Badge>
            )}
            <span className="text-[11px] text-muted-foreground font-normal">
              — VM destroys & GOAD extension removals
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <VmOperationLogList
            entries={vmOperationEntries}
            loading={vmOperationLoading}
            refreshing={vmOperationRefreshing}
            paginationResetKey={selectedRangeId ?? ""}
            onRefresh={() =>
              void queryClient.invalidateQueries({
                queryKey: queryKeys.vmOperationLog(scopeTag, selectedRangeId),
              })
            }
            emptyMessage={
              selectedRangeId
                ? "No VM destroys or extension removals recorded for this range"
                : "Select a range to see its VM operation history"
            }
          />
        </CardContent>
      </Card>
      )}
    </div>
  )
}
