"use client"

import { createContext, useContext, useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from "react"
import { appendStreamLines } from "@/lib/logs/log-buffer"
import { createStreamScope } from "@/lib/logs/deploy-log-scope"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { followDeployLogStream, RECONNECT_MAX_ATTEMPTS } from "@/lib/logs/deploy-log-follow"

export type StartRangeStreamOptions = {
  /**
   * When true (default for a new stream with rangeId), the server skips log lines
   * that already exist at connection time — only NEW output appears (good for a
   * fresh deploy). When false, the full current Ludus log buffer is emitted first
   * (needed after refresh / navigation / reconnect so the panel is not blank).
   */
  snapshotStart?: boolean
  /**
   * Unix ms when the **current** Ludus deploy began (e.g. from deploy log history).
   * When set, the Deploy Logs elapsed timer survives refresh. Omit to use the
   * moment the EventSource opens (`Date.now()`).
   */
  deployElapsedAnchorMs?: number
}

interface DeployLogContextValue {
  lines: string[]
  isStreaming: boolean
  rangeState: string | null
  /** The rangeId currently being streamed (null when idle). */
  activeRangeId: string | null
  /** Unix-ms timestamp of when the current stream started (null when idle). */
  streamStartedAt: number | null
  startStreaming: (rangeId?: string, opts?: StartRangeStreamOptions) => void
  stopStreaming: () => void
  clearLogs: () => void
  /**
   * Re-read rangeState from PocketBase (GET /api/range/pb-status) so the Deploy
   * Status badge updates immediately after abort / external state changes — the
   * SSE stream alone does not push a new [STATE] after the connection closed.
   */
  /** Returns normalized PocketBase rangeState, or null if unavailable. */
  refreshRangeStateFromServer: (rangeId: string) => Promise<string | null>
}

const DeployLogContext = createContext<DeployLogContextValue | null>(null)

export function DeployLogProvider({ children }: { children: React.ReactNode }) {
  const [lines, setLines] = useState<string[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [rangeState, setRangeState] = useState<string | null>(null)
  const [activeRangeId, setActiveRangeId] = useState<string | null>(null)
  const [streamStartedAt, setStreamStartedAt] = useState<number | null>(null)

  const scopeTag = useEffectiveScopeTag()
  const [streamScope] = useState(() => createStreamScope(scopeTag))

  const abortRef = useRef<AbortController | null>(null)
  /** Bumps when the pane moves to another stream, so a late state read is not shown on it. */
  const paneGenRef = useRef(0)

  const stopStreaming = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setIsStreaming(false)
  }, [])

  const refreshRangeStateFromServer = useCallback(async (rangeId: string): Promise<string | null> => {
    if (!rangeId?.trim()) return null
    const pane = paneGenRef.current
    try {
      const res = await fetch(
        `/api/range/pb-status?rangeId=${encodeURIComponent(rangeId.trim())}`,
        { cache: "no-store" },
      )
      if (!res.ok) return null
      const data = (await res.json()) as { rangeState?: string }
      const rs = data.rangeState
      if (typeof rs === "string" && rs.trim()) {
        const upper = rs.trim().toUpperCase()
        if (paneGenRef.current === pane) setRangeState(upper)
        return upper
      }
    } catch {
      /* ignore network errors */
    }
    return null
  }, [])

  const startStreaming = useCallback((rangeId?: string, opts?: StartRangeStreamOptions) => {
    // A page of the previous identity may still hold this callback after an await.
    if (!streamScope.owns(scopeTag)) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    paneGenRef.current++

    const anchor = opts?.deployElapsedAnchorMs
    setActiveRangeId(rangeId ?? null)
    setIsStreaming(true)
    setRangeState(null)
    setLines([])
    setStreamStartedAt(typeof anchor === "number" && Number.isFinite(anchor) ? anchor : Date.now())

    const streamRangeId = rangeId?.trim() ?? ""
    const append = (line: string | string[]) => setLines((prev) => appendStreamLines(prev, line))

    // The server polls Ludus every 2 s and pushes new lines and state changes.
    // SSE is the single owner of live lines; it also sends the backlog when
    // snapshotStart is false (refresh/navigation).
    void followDeployLogStream({
      rangeId: streamRangeId || undefined,
      snapshotStart: opts?.snapshotStart ?? Boolean(rangeId),
      signal: ctrl.signal,
      onState: setRangeState,
      onLines: append,
      onReconnect: ({ rotated, sawLine, attempt, delayMs }) => {
        if (rotated) return
        void refreshRangeStateFromServer(streamRangeId)
        if (sawLine) return
        append(
          `[LUDUS] Log stream blip — reconnecting in ${Math.round(delayMs / 1000)}s (attempt ${attempt}/${RECONNECT_MAX_ATTEMPTS})…`,
        )
      },
    }).then((end) => {
      // Stopped, or replaced by a newer stream that now owns the pane.
      if (end.kind === "aborted" || abortRef.current !== ctrl) return
      abortRef.current = null
      setIsStreaming(false)
      if (end.kind === "done") setRangeState(end.state)
      else if (end.kind === "error") append(end.message)
      else {
        if (streamRangeId) void refreshRangeStateFromServer(streamRangeId)
        if (!end.sawLine) append("[ERROR] Deploy log stream disconnected and could not auto-reconnect.")
      }
    })
  }, [refreshRangeStateFromServer, scopeTag, streamScope])

  const clearLogs = useCallback(() => {
    paneGenRef.current++
    setLines([])
    setRangeState(null)
    setActiveRangeId(null)
    setStreamStartedAt(null)
  }, [])

  // The pane outlives pages, so it must not outlive the user it was opened for.
  // A layout effect runs before the new pages' effects can start their stream.
  useLayoutEffect(() => {
    if (!streamScope.moveTo(scopeTag)) return
    stopStreaming()
    clearLogs()
  }, [scopeTag, streamScope, stopStreaming, clearLogs])

  // Clean up on provider unmount
  useEffect(() => () => stopStreaming(), [stopStreaming])

  const value = useMemo<DeployLogContextValue>(
    () => ({
      lines,
      isStreaming,
      rangeState,
      activeRangeId,
      streamStartedAt,
      startStreaming,
      stopStreaming,
      clearLogs,
      refreshRangeStateFromServer,
    }),
    [
      lines,
      isStreaming,
      rangeState,
      activeRangeId,
      streamStartedAt,
      startStreaming,
      stopStreaming,
      clearLogs,
      refreshRangeStateFromServer,
    ],
  )

  return <DeployLogContext.Provider value={value}>{children}</DeployLogContext.Provider>
}

export function useDeployLogContext() {
  const ctx = useContext(DeployLogContext)
  if (!ctx) throw new Error("useDeployLogContext must be used within DeployLogProvider")
  return ctx
}
