"use client"

import { createContext, useContext, useState, useRef, useCallback, useEffect, useMemo } from "react"
import { appendStreamLines } from "@/lib/logs/log-buffer"
import { isBlankDeployLogLine, isDeployStreamHeartbeat } from "@/lib/logs/log-line-timestamp"
import {
  buildDeployLogStreamUrl,
  isDeployLogRotateFrame,
  parseDeployLogStreamCursor,
  type DeployLogStreamCursor,
} from "@/lib/logs/deploy-log-stream-cursor"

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
  /**
   * When true, keep existing log lines and do not reset the elapsed timer.
   * Used for automatic reconnect after a transient SSE blip.
   */
  reconnect?: boolean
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

const RECONNECT_BASE_MS = 1500
const RECONNECT_MAX_MS = 15000
const RECONNECT_MAX_ATTEMPTS = 40
const ROTATE_RECONNECT_MS = 250

export function DeployLogProvider({ children }: { children: React.ReactNode }) {
  const [lines, setLines] = useState<string[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [rangeState, setRangeState] = useState<string | null>(null)
  const [activeRangeId, setActiveRangeId] = useState<string | null>(null)
  const [streamStartedAt, setStreamStartedAt] = useState<number | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const isStreamingRef = useRef(false)
  const targetRangeRef = useRef<string | undefined>(undefined)
  const intentionalStopRef = useRef(false)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reconnectAttemptRef = useRef(0)
  const streamStartedAtRef = useRef<number | null>(null)
  const cursorRef = useRef<DeployLogStreamCursor | null>(null)
  const sawDeployingRef = useRef(false)
  const initialSnapshotStartRef = useRef(false)
  const startStreamingRef = useRef<(rangeId?: string, opts?: StartRangeStreamOptions) => void>(() => {})

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
  }, [])

  const stopStreaming = useCallback(() => {
    intentionalStopRef.current = true
    clearReconnectTimer()
    reconnectAttemptRef.current = 0
    cursorRef.current = null
    sawDeployingRef.current = false
    abortRef.current?.abort()
    abortRef.current = null
    isStreamingRef.current = false
    setIsStreaming(false)
  }, [clearReconnectTimer])

  const refreshRangeStateFromServer = useCallback(async (rangeId: string): Promise<string | null> => {
    if (!rangeId?.trim()) return null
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
        setRangeState(upper)
        return upper
      }
    } catch {
      /* ignore network errors */
    }
    return null
  }, [])

  const startStreaming = useCallback((rangeId?: string, opts?: StartRangeStreamOptions) => {
    clearReconnectTimer()
    abortRef.current?.abort()
    abortRef.current = null

    const isReconnect = Boolean(opts?.reconnect)
    if (!isReconnect) {
      intentionalStopRef.current = false
      reconnectAttemptRef.current = 0
      cursorRef.current = null
      sawDeployingRef.current = false
      initialSnapshotStartRef.current = opts?.snapshotStart ?? Boolean(rangeId)
    }

    const resumeCursor = isReconnect ? cursorRef.current : null
    const snapshotStart = isReconnect
      ? resumeCursor != null
        ? false
        : (opts?.snapshotStart ?? initialSnapshotStartRef.current)
      : initialSnapshotStartRef.current
    const anchor =
      typeof opts?.deployElapsedAnchorMs === "number" && Number.isFinite(opts.deployElapsedAnchorMs)
        ? opts.deployElapsedAnchorMs
        : isReconnect && streamStartedAtRef.current != null
          ? streamStartedAtRef.current
          : Date.now()
    /** Per-connection id — targetRangeRef updates before an older read can reconnect. */
    const streamRangeId = rangeId?.trim() ?? ""

    targetRangeRef.current = rangeId
    intentionalStopRef.current = false
    isStreamingRef.current = true
    setActiveRangeId(rangeId ?? null)
    setIsStreaming(true)
    if (!isReconnect) {
      setRangeState(null)
      setLines([])
      setStreamStartedAt(anchor)
      streamStartedAtRef.current = anchor
    } else if (streamStartedAtRef.current == null) {
      setStreamStartedAt(anchor)
      streamStartedAtRef.current = anchor
    }

    // Build the URL for the server-side SSE stream.  The server polls the Ludus
    // API internally every 2 s and pushes incremental log lines + state changes.
    // SSE is the single owner of live lines; it also sends the backlog when
    // snapshotStart is false (refresh/navigation), and resumes from the last
    // `id:` line cursor on 30-minute stream rotation or transient reconnects.
    const url = buildDeployLogStreamUrl(window.location.origin, {
      rangeId,
      snapshotStart,
      cursor: resumeCursor,
      wasDeploying: isReconnect && sawDeployingRef.current,
    })

    const ctrl = new AbortController()
    abortRef.current = ctrl
    const accept = (raw: string) => {
      // Keepalive so a quiet deploy does not look like a dead stream.
      if (isDeployStreamHeartbeat(raw)) return
      if (raw.startsWith("[STATE] ")) {
        const nextState = raw.slice(8).trim()
        if (nextState === "DEPLOYING" || nextState === "WAITING") {
          sawDeployingRef.current = true
        }
        setRangeState(nextState)
        reconnectAttemptRef.current = 0
      } else if (raw.startsWith("[DONE] ")) {
        setRangeState(raw.slice(7).trim())
        stopStreaming()
      } else if (raw.startsWith("[ERROR] ")) {
        setLines((prev) => appendStreamLines(prev, raw))
        stopStreaming()
      } else if (raw.startsWith("[LUDUS] ") || raw.startsWith("[GOAD] ")) {
        if (!isBlankDeployLogLine(raw)) {
          setLines((prev) => appendStreamLines(prev, raw))
        }
        reconnectAttemptRef.current = 0
      }
    }
    // EventSource reports a closed stream as a failure and never shows the
    // lines that already arrived. fetch reads those bytes, then reconnects
    // only when the body never started.
    void (async () => {
      let sawLine = false
      let rotated = false
      const processLine = (line: string) => {
        if (line.startsWith("id: ")) {
          const parsed = parseDeployLogStreamCursor(line.slice(4).trim())
          if (parsed) cursorRef.current = parsed
          sawLine = true
          return
        }
        // Comment frames (`: ping`, `: rotate`) are keepalives and rotation
        // signals. They count as traffic so a quiet playbook does not look dead.
        if (line.startsWith(":")) {
          if (isDeployLogRotateFrame(line)) {
            rotated = true
            reconnectAttemptRef.current = 0
          }
          sawLine = true
          return
        }
        if (!line.startsWith("data: ")) return
        sawLine = true
        accept(line.slice(6))
      }
      try {
        const res = await fetch(url, { signal: ctrl.signal, credentials: "same-origin" })
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
        const reader = res.body.getReader()
        const dec = new TextDecoder()
        let buf = ""
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            buf += dec.decode()
            if (buf) {
              for (const line of buf.split("\n")) processLine(line)
            }
            break
          }
          buf += dec.decode(value, { stream: true })
          const parts = buf.split("\n")
          buf = parts.pop() ?? ""
          for (const line of parts) processLine(line)
        }
      } catch (err) {
        if ((err as Error).name === "AbortError" || intentionalStopRef.current) return
      }
      if (intentionalStopRef.current || !isStreamingRef.current) {
        isStreamingRef.current = false
        setIsStreaming(false)
        return
      }
      if (!rotated && streamRangeId) void refreshRangeStateFromServer(streamRangeId)
      if (abortRef.current === ctrl) abortRef.current = null
      if (!streamRangeId) {
        isStreamingRef.current = false
        setIsStreaming(false)
        return
      }
      let delay = ROTATE_RECONNECT_MS
      if (!rotated) {
        const attempt = reconnectAttemptRef.current + 1
        if (attempt > RECONNECT_MAX_ATTEMPTS) {
          isStreamingRef.current = false
          setIsStreaming(false)
          if (!sawLine) {
            setLines((prev) =>
              appendStreamLines(prev, "[ERROR] Deploy log stream disconnected and could not auto-reconnect."),
            )
          }
          return
        }
        reconnectAttemptRef.current = attempt
        delay = Math.min(RECONNECT_BASE_MS * Math.pow(1.5, attempt - 1), RECONNECT_MAX_MS)
        if (!sawLine) {
          setLines((prev) =>
            appendStreamLines(
              prev,
              `[LUDUS] Log stream blip — reconnecting in ${Math.round(delay / 1000)}s (attempt ${attempt}/${RECONNECT_MAX_ATTEMPTS})…`,
            ),
          )
        }
      }
      clearReconnectTimer()
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null
        if (intentionalStopRef.current) return
        const rid = targetRangeRef.current
        if (!rid) {
          isStreamingRef.current = false
          setIsStreaming(false)
          return
        }
        startStreamingRef.current(rid, {
          reconnect: true,
          snapshotStart: cursorRef.current == null ? initialSnapshotStartRef.current : false,
          deployElapsedAnchorMs: streamStartedAtRef.current ?? undefined,
        })
      }, delay)
    })()
  }, [stopStreaming, refreshRangeStateFromServer, clearReconnectTimer])

  startStreamingRef.current = startStreaming

  const clearLogs = useCallback(() => {
    setLines([])
    setRangeState(null)
    setActiveRangeId(null)
    setStreamStartedAt(null)
    streamStartedAtRef.current = null
    cursorRef.current = null
    sawDeployingRef.current = false
  }, [])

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
