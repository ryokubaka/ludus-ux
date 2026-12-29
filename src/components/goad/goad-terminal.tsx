"use client"

import { useEffect, useRef, useCallback, useState, useMemo } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowDown } from "lucide-react"
import { cn } from "@/lib/core/utils"
import { LOG_PANE_WALL_CLOCK_CLASS } from "@/lib/logs/log-line-timestamp"
import { parseLogLine, LOG_VIRTUALIZE_THRESHOLD, type ParsedLogLine } from "@/lib/logs/log-line-render"
import { stripAnsi } from "@/lib/logs/strip-ansi"
import { fetchGoadTaskLogLines } from "@/lib/goad/goad-task-lines"
import { newGoadRunRequestId, recoverGoadTaskId, requestGoadTaskStop } from "@/components/goad/goad-stop-request"
import { waitForGoadTaskExit } from "@/lib/goad/goad-task-exit-poll"
import { appendStreamLines } from "@/lib/logs/log-buffer"
import { readSseLines, sseDataPayload } from "@/lib/logs/sse-lines"
import { usePauseAwareLines } from "@/components/range/use-pause-aware-lines"
import { useLogSearch } from "@/components/range/use-log-search"
import { useResizableHeight } from "@/components/range/use-resizable-height"
import {
  LogDockToolbar,
  LogDockSearchBar,
  type LogDockTheme,
  type LogFontSize,
  DEFAULT_FONT_SIZE,
} from "@/components/range/log-dock-toolbar"

function GoadLineContent({ parsed }: { parsed: ParsedLogLine }) {
  const wallTsNode = parsed.wallTs ? (
    <>
      <span className={LOG_PANE_WALL_CLOCK_CLASS}>[{parsed.wallTs}]</span>
      <span> </span>
    </>
  ) : null
  if (parsed.isRecap && parsed.segments) {
    return (
      <>
        {wallTsNode}
        {parsed.segments.map((seg, j) => (
          <span key={j} className={seg.cls}>{seg.text}</span>
        ))}
      </>
    )
  }
  return (
    <>
      {wallTsNode}
      <span className={cn(parsed.bodyCls, "min-w-0")}>{parsed.body}</span>
    </>
  )
}

interface GoadTerminalProps {
  lines: string[]
  onClear?: () => void
  /** Reconnect range / deploy log SSE (shown in toolbar when set). */
  onRefresh?: () => void
  refreshLoading?: boolean
  className?: string
  label?: string
  /** Allow the user to drag-resize the terminal body height. Defaults to true. */
  resizable?: boolean
  /** localStorage key for persisting the dragged height. */
  resizeKey?: string
}

const BOTTOM_THRESHOLD = 80

export function GoadTerminal({ lines, onClear, onRefresh, refreshLoading, className, label, resizable = true, resizeKey }: GoadTerminalProps) {
  const containerRef        = useRef<HTMLDivElement>(null)
  const userScrolledUpRef   = useRef(false)
  const prevScrollTopRef    = useRef(0)
  const prevLinesLenRef     = useRef(0)
  const [showJumpBtn, setShowJumpBtn] = useState(false)

  // ── Toolbar state ─────────────────────────────────────────────────────────
  const [localAutoScroll, setLocalAutoScroll] = useState(true)
  const [fontSize, setFontSize] = useState<LogFontSize>(DEFAULT_FONT_SIZE)
  const [wrap, setWrap]         = useState(true)
  const [theme, setTheme]       = useState<LogDockTheme>("dark")

  // ── Pause ─────────────────────────────────────────────────────────────────
  const { displayLines, paused, frozenAt, pause, resume } = usePauseAwareLines(lines)

  // Strip ANSI + classify once per [lines, theme] instead of every render.
  const parsedLines = useMemo(
    () => displayLines.map((line) => parseLogLine(stripAnsi(line), theme)),
    [displayLines, theme],
  )

  const useVirtual = parsedLines.length > LOG_VIRTUALIZE_THRESHOLD
  // TanStack Virtual returns functions the React compiler cannot memoize.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: parsedLines.length,
    getScrollElement: () => containerRef.current,
    estimateSize: () => Math.round(fontSize * 1.7),
    overscan: 16,
  })

  // Row heights change with wrap / font size — drop cached measurements.
  useEffect(() => {
    if (useVirtual) rowVirtualizer.measure()
  }, [wrap, fontSize, useVirtual, rowVirtualizer])

  // Height-only drag resize. Seed only from a stored value so the parent's
  // fixed/flex height controls the terminal until the user drags the grip.
  useResizableHeight(resizable, containerRef, {
    storageKey: resizeKey ?? `lux-goad-termsize-${label ?? "default"}`,
    defaultHeight: null,
  })

  // ── Search (search against ANSI-stripped text, operate on display view) ───
  const {
    searchOpen,
    searchQuery,
    setSearchQuery,
    setSearchOpen,
    currentMatchIdx,
    matchIndices,
    matchSet,
    searchInputRef,
    matchLineRefsRef,
    navigateMatch,
    toggleSearch,
    handleSearchKeyDown,
  } = useLogSearch(displayLines, {
    normalizeLine: stripAnsi,
    getScrollToMatch: () =>
      useVirtual ? (idx: number) => rowVirtualizer.scrollToIndex(idx, { align: "center" }) : null,
  })

  // ── Auto-scroll new lines ─────────────────────────────────────────────────
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const hasNew = displayLines.length > prevLinesLenRef.current
    prevLinesLenRef.current = displayLines.length

    if (displayLines.length === 0) {
      userScrolledUpRef.current = false
      prevScrollTopRef.current  = 0
      setShowJumpBtn(false)
      return
    }

    if (!localAutoScroll) {
      if (hasNew) setShowJumpBtn(true)
      return
    }

    if (!userScrolledUpRef.current) {
      if (useVirtual && parsedLines.length > 0) {
        rowVirtualizer.scrollToIndex(parsedLines.length - 1, { align: "end" })
      } else {
        el.scrollTop = el.scrollHeight
      }
      prevScrollTopRef.current = el.scrollTop
    } else if (hasNew) {
      setShowJumpBtn(true)
    }
  }, [displayLines, localAutoScroll, useVirtual, rowVirtualizer, parsedLines.length])

  const handleScroll = () => {
    const el = containerRef.current
    if (!el) return
    const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_THRESHOLD
    if (isNearBottom) {
      userScrolledUpRef.current = false
      setShowJumpBtn(false)
    } else if (el.scrollTop < prevScrollTopRef.current) {
      userScrolledUpRef.current = true
    }
    prevScrollTopRef.current = el.scrollTop
  }

  const scrollToBottom = () => {
    const el = containerRef.current
    if (!el) return
    if (useVirtual && parsedLines.length > 0) {
      rowVirtualizer.scrollToIndex(parsedLines.length - 1, { align: "end" })
    } else {
      el.scrollTop = el.scrollHeight
    }
    prevScrollTopRef.current   = el.scrollTop
    userScrolledUpRef.current  = false
    setShowJumpBtn(false)
  }

  // ── Toolbar left slot: mac dots + label ───────────────────────────────────
  const dark = theme === "dark"
  const leftSlot = (
    <div className="flex items-center gap-2">
      <div className="flex gap-1.5 flex-shrink-0">
        <div className="w-3 h-3 rounded-full bg-red-500/80" />
        <div className="w-3 h-3 rounded-full bg-yellow-500/80" />
        <div className="w-3 h-3 rounded-full bg-green-500/80" />
      </div>
      {paused ? (
        <span className="text-status-warning font-mono text-xs ml-1">
          Paused · {frozenAt} / {lines.length}
        </span>
      ) : (
        <span className={cn("text-xs font-mono ml-1", dark ? "text-muted-foreground" : "text-black")}>
          {label ?? "GOAD terminal"}
        </span>
      )}
    </div>
  )

  return (
    <div className={cn("flex flex-col min-h-0", className)}>
      {/* Terminal header chrome */}
      <div className={cn(
        "border rounded-t-lg border-b-0 flex-shrink-0",
        dark ? "bg-black border-zinc-800" : "bg-card border-border",
      )}>
        <LogDockToolbar
          lines={lines}
          downloadFilename={`goad-${label ?? "terminal"}`}
          paused={paused}
          onPause={() => pause(lines.length)}
          onResume={() => { resume(); scrollToBottom() }}
          autoScroll={localAutoScroll}
          onAutoScrollToggle={() => setLocalAutoScroll(v => !v)}
          fontSize={fontSize}
          onFontSizeChange={setFontSize}
          wrap={wrap}
          onWrapToggle={() => setWrap(v => !v)}
          theme={theme}
          onThemeToggle={() => setTheme(t => t === "dark" ? "light" : "dark")}
          searchOpen={searchOpen}
          onSearchToggle={toggleSearch}
          onClear={onClear ? () => { resume(); onClear() } : undefined}
          onRefresh={onRefresh}
          refreshLoading={refreshLoading}
          leftSlot={leftSlot}
          className="border-b-0 rounded-t-lg"
        />
        {searchOpen && (
          <LogDockSearchBar
            searchQuery={searchQuery}
            setSearchQuery={setSearchQuery}
            matchIndices={matchIndices}
            currentMatchIdx={currentMatchIdx}
            navigateMatch={navigateMatch}
            onClose={() => setSearchOpen(false)}
            searchInputRef={searchInputRef}
            handleSearchKeyDown={handleSearchKeyDown}
            theme={theme}
          />
        )}
      </div>

      {/* Log body */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={containerRef}
          onScroll={handleScroll}
          className={cn(
            "border rounded-b-lg p-4 font-mono overflow-y-auto min-w-0 w-full",
            resizable ? "min-h-[12rem] flex-1" : "h-full min-h-0 flex-1",
            dark ? "border-zinc-800 border-t-0" : "border-border",
            dark ? "bg-black text-gray-200" : "bg-gray-50 text-black",
            wrap ? "whitespace-pre-wrap break-words overflow-x-hidden" : "whitespace-pre overflow-x-auto",
            resizable && "resize-y",
          )}
          style={{ fontSize: `${fontSize}px`, lineHeight: "1.5", ...(resizable ? { maxHeight: "90vh" } : {}) }}
        >
          {displayLines.length === 0 ? (
            <p className="italic text-gray-600">
              Waiting for output…
            </p>
          ) : useVirtual ? (
            <div
              className={cn(
                "m-0 font-mono leading-relaxed min-w-0",
                wrap ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : "whitespace-pre",
              )}
              style={{ fontSize: "inherit", position: "relative", height: rowVirtualizer.getTotalSize(), width: "100%" }}
            >
              {rowVirtualizer.getVirtualItems().map((vi) => {
                const i = vi.index
                const parsed = parsedLines[i]
                const isMatch      = searchQuery.trim() !== "" && matchSet.has(i)
                const isCurrent    = isMatch && matchIndices[currentMatchIdx] === i
                const highlightCls = isCurrent ? "bg-status-warning/40" : isMatch ? "bg-status-warning/20" : ""
                return (
                  <div
                    key={i}
                    data-index={i}
                    ref={rowVirtualizer.measureElement}
                    className={cn(highlightCls, wrap && (parsed.isRecap ? "min-w-0" : "min-w-0 break-words"))}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      transform: `translateY(${vi.start}px)`,
                      width: wrap ? "100%" : "max-content",
                      minWidth: wrap ? undefined : "100%",
                    }}
                  >
                    {parsed.isBlank ? null : <GoadLineContent parsed={parsed} />}
                  </div>
                )
              })}
            </div>
          ) : (
            <div
              className={cn(
                "m-0 font-mono leading-relaxed min-w-0",
                // `<pre>` UA stylesheet uses white-space:pre and blocked parent pre-wrap; use a div so wrap matches LogViewer.
                wrap ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : "whitespace-pre",
              )}
              style={{ fontSize: "inherit" }}
            >
              {parsedLines.map((parsed, i) => {
                if (parsed.isBlank) return null

                const isMatch      = searchQuery.trim() !== "" && matchSet.has(i)
                const isCurrent    = isMatch && matchIndices[currentMatchIdx] === i
                const highlightCls = isCurrent ? "bg-status-warning/40" : isMatch ? "bg-status-warning/20" : ""
                const refCallback  = isMatch
                  ? (el: HTMLDivElement | null) => {
                      if (el) matchLineRefsRef.current.set(i, el)
                      else matchLineRefsRef.current.delete(i)
                    }
                  : undefined

                return (
                  <div
                    key={i}
                    ref={refCallback}
                    className={cn(highlightCls, wrap && (parsed.isRecap ? "min-w-0" : "min-w-0 break-words"))}
                  >
                    <GoadLineContent parsed={parsed} />
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {showJumpBtn && (
          <button
            onClick={scrollToBottom}
            className="absolute bottom-3 right-3 flex items-center gap-1.5 px-2.5 py-1 rounded-full
                       bg-gray-700/90 text-gray-200 text-xs font-mono shadow-lg
                       hover:bg-gray-600 transition-colors z-10"
          >
            <ArrowDown className="h-3 w-3" />
            new output
          </button>
        )}
      </div>
    </div>
  )
}

// ── useGoadStream ─────────────────────────────────────────────────────────────

interface GoadStreamConnection {
  controller: AbortController
  taskId: string | null
  /** Started by `run()`: the caller awaits the exit code and does follow-up work. */
  isRun: boolean
  /** The exit was reported, so there is nothing left to follow. */
  settled: boolean
  /** Names a `run()` to the server until its task id arrives. Null for a resumed task. */
  requestId: string | null
  /** LUX messages the task file does not contain. Kept below its lines. */
  notices: string[]
}

export type UseGoadStreamOptions = {
  /** Same headers as other LUX API calls (e.g. impersonation) — required for GET /tasks/:id + resume SSE. */
  getExtraHeaders?: () => Record<string, string>
}

/**
 * Hook for streaming GOAD command output via SSE.
 * Task IDs are stored server-side (goad_tasks SQLite table). The page-level
 * server-fallback effect in goad/[id]/page.tsx queries /api/goad/tasks on
 * mount to auto-resume any in-flight task, making GOAD logs visible across
 * browsers, incognito sessions, and admin impersonation without sessionStorage.
 */
export function useGoadStream(options?: UseGoadStreamOptions) {
  const [lines, setLines] = useState<string[]>([])
  const [isRunning, setIsRunning] = useState(false)
  const [exitCode, setExitCode] = useState<number | null>(null)
  const [taskId, setTaskId] = useState<string | null>(null)
  /** Connection that owns this hook's state. Null after clear() or unmount. */
  const connectionRef = useRef<GoadStreamConnection | null>(null)
  const filePollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  /** Bumps when the polled task changes so a late read of an older task cannot replace the new log. */
  const filePollGenRef = useRef(0)
  const getExtraHeadersRef = useRef(options?.getExtraHeaders)
  getExtraHeadersRef.current = options?.getExtraHeaders

  const stopFilePoll = useCallback(() => {
    filePollGenRef.current++
    if (filePollRef.current) {
      clearInterval(filePollRef.current)
      filePollRef.current = null
    }
  }, [])

  const pullTaskFile = useCallback(async (taskIdToPull: string) => {
    const gen = filePollGenRef.current
    const next = await fetchGoadTaskLogLines(taskIdToPull, getExtraHeadersRef.current?.() ?? {}).catch(() => [])
    if (filePollGenRef.current !== gen || next.length === 0) return
    const shown = [...next, ...(connectionRef.current?.notices ?? [])]
    setLines((prev) => (shown.length >= prev.length ? shown : prev))
  }, [])

  const startFilePoll = useCallback((taskIdToPoll: string) => {
    stopFilePoll()
    void pullTaskFile(taskIdToPoll)
    filePollRef.current = setInterval(() => {
      void pullTaskFile(taskIdToPoll)
    }, 2000)
  }, [pullTaskFile, stopFilePoll])

  /**
   * Drop the current connection without touching the server task. A `run()`
   * whose task id has not arrived yet stays open until it does: its caller
   * still needs the exit code.
   */
  const releaseConnection = useCallback(() => {
    const previous = connectionRef.current
    connectionRef.current = null
    stopFilePoll()
    if (previous && (!previous.isRun || previous.taskId)) previous.controller.abort()
  }, [stopFilePoll])

  const connectToStream = useCallback(async (
    url: string,
    fetchOptions: RequestInit,
    source: { taskId: string } | { requestId: string },
  ): Promise<number | null> => {
    releaseConnection()
    const resumeTaskId = "taskId" in source ? source.taskId : null
    const connection: GoadStreamConnection = {
      controller: new AbortController(),
      taskId: resumeTaskId,
      isRun: resumeTaskId === null,
      settled: false,
      requestId: "requestId" in source ? source.requestId : null,
      notices: [],
    }
    connectionRef.current = connection
    const isCurrent = () => connectionRef.current === connection
    const { signal } = connection.controller

    setTaskId(resumeTaskId)
    setLines([])
    setExitCode(null)
    setIsRunning(true)
    let streamExit: number | null = null

    const merged = new Headers()
    for (const [k, v] of Object.entries(getExtraHeadersRef.current?.() ?? {})) {
      if (v) merged.set(k, v)
    }
    if (fetchOptions.headers) {
      new Headers(fetchOptions.headers).forEach((v, k) => merged.set(k, v))
    }

    if (resumeTaskId) startFilePoll(resumeTaskId)

    const dispatchPayload = (line: string) => {
      // Capture task ID emitted by the execute route
      if (connection.isRun && line.startsWith("[TASKID] ")) {
        const tid = line.slice(9).trim()
        connection.taskId = tid
        if (isCurrent()) {
          setTaskId(tid)
          startFilePoll(tid)
        } else {
          connection.controller.abort()
        }
        return // hide [TASKID] lines from display
      }
      if (line.startsWith("[EXIT] ")) {
        const matched = line.match(/code (-?\d+)/)?.[1]
        const code = matched == null ? Number.NaN : parseInt(matched, 10)
        streamExit = Number.isNaN(code) ? null : code
      }
      // The task file poll owns the pane. A buffered stream would append the same lines later.
      if (!isCurrent() || filePollRef.current) return
      setLines((prev) => appendStreamLines(prev, line))
    }

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        headers: merged,
        credentials: "include",
        signal,
      })
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
      await readSseLines(response.body, (batch) => {
        for (const raw of batch) {
          const payload = sseDataPayload(raw)
          if (payload !== null) dispatchPayload(payload)
        }
      })
    } catch (err) {
      if (!signal.aborted && isCurrent()) {
        setLines((prev) => appendStreamLines(prev, `[ERROR] ${(err as Error).message}`))
      }
    }

    // The connection can break before [TASKID] while the server goes on to
    // create the task.
    if (connection.requestId && !connection.taskId && !signal.aborted) {
      const recovered = await recoverGoadTaskId({
        requestId: connection.requestId,
        headers: () => getExtraHeadersRef.current?.() ?? {},
        cancelled: () => signal.aborted,
      })
      if (recovered && !signal.aborted) {
        connection.taskId = recovered
        if (isCurrent()) {
          setTaskId(recovered)
          startFilePoll(recovered)
        }
      }
    }

    if (streamExit === null && connection.taskId && (connection.isRun || isCurrent())) {
      // SSE can end while the server task is still running (proxy idle cut,
      // stop(), navigation). Callers of run() restore range config after the
      // exit, so that wait continues without the pane; a resumed viewer does not.
      streamExit = await waitForGoadTaskExit({
        taskId: connection.taskId,
        headers: () => getExtraHeadersRef.current?.() ?? {},
        intervalMs: () => (isCurrent() ? 3_000 : 10_000),
        cancelled: () => !connection.isRun && !isCurrent(),
      })
    }

    if (isCurrent()) {
      if (filePollRef.current) {
        clearInterval(filePollRef.current)
        filePollRef.current = null
      }
      // Lines written after the last interval tick.
      if (connection.taskId) await pullTaskFile(connection.taskId)
    }
    if (isCurrent()) {
      connection.settled = true
      if (streamExit !== null) setExitCode(streamExit)
      setIsRunning(false)
    }
    return streamExit
  }, [pullTaskFile, releaseConnection, startFilePoll])

  const resumeTask = useCallback(
    (tid: string) => connectToStream(`/api/goad/tasks/${encodeURIComponent(tid)}/stream`, {}, { taskId: tid }),
    [connectToStream],
  )

  // Next keeps a page's state while it is hidden and runs effect cleanups on the
  // way out. Close the connection there, and follow the same task again if the
  // page comes back.
  const resumeOnShowRef = useRef<string | null>(null)
  useEffect(() => {
    const tid = resumeOnShowRef.current
    resumeOnShowRef.current = null
    if (tid) void resumeTask(tid)
    return () => {
      const connection = connectionRef.current
      resumeOnShowRef.current = connection && !connection.settled ? connection.taskId : null
      releaseConnection()
    }
  }, [releaseConnection, resumeTask])

  const run = useCallback(async (
    args: string,
    instanceId?: string,
    /** apiKey is optional: when absent, the server uses the session cookie's impersonation key. */
    impersonateAs?: { username: string; apiKey?: string },
    /** Dedicated Ludus rangeID — injected as LUDUS_RANGE_ID so GOAD targets
     *  only this instance's range, leaving other ranges untouched. */
    rangeId?: string,
    /** Passed to Ludus wrapper as `--tags` on each `ludus range deploy` (allowlist server-side). */
    ludusDeployTags?: string[],
    /** Wizard review YAML — injected before GOAD `ludus range config set`. */
    workspaceConfigYaml?: string,
    /** Passed to Ludus wrapper as `--only-roles` on each `ludus range deploy`. */
    ludusOnlyRoles?: string[],
    /** Ask the server to run this install as the dedicated hotclone user. */
    hotcloneOperator?: boolean,
  ) => {
    const requestId = newGoadRunRequestId()
    return connectToStream(
      "/api/goad/execute",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          args,
          requestId,
          instanceId,
          impersonateAs,
          rangeId,
          ...(ludusDeployTags && ludusDeployTags.length > 0 ? { ludusDeployTags } : {}),
          ...(workspaceConfigYaml?.trim() ? { workspaceConfigYaml } : {}),
          ...(ludusOnlyRoles && ludusOnlyRoles.length > 0 ? { ludusOnlyRoles } : {}),
          ...(hotcloneOperator ? { hotcloneOperator: true } : {}),
        }),
      },
      { requestId },
    )
  }, [connectToStream])

  /** Resolves false when the server did not accept the stop. The task is then still followed. */
  const stop = useCallback(async (opts?: { asError?: boolean }): Promise<boolean> => {
    // Read the live connection: `taskId` state can lag behind a run that just started.
    const connection = connectionRef.current
    if (!connection) {
      setIsRunning(false)
      return true
    }
    // The server kills the SSH/ansible process, also when the original SSE
    // connection is gone (e.g. after sign-out/back-in + resume).
    const result = await requestGoadTaskStop({
      id: connection.taskId ?? connection.requestId ?? "",
      asError: opts?.asError === true,
      headers: getExtraHeadersRef.current?.() ?? {},
    })
    if (!result.ok) {
      const notice = `[ERROR] LUX could not stop this task: ${result.error}. It may still be running.`
      connection.notices.push(notice)
      if (connectionRef.current === connection) setLines((prev) => [...prev, notice])
      return false
    }
    if (connectionRef.current !== connection) return true
    connection.controller.abort()
    setIsRunning(false)
    return true
  }, [])

  const clear = useCallback(() => {
    releaseConnection()
    setLines([])
    setExitCode(null)
    setTaskId(null)
    setIsRunning(false)
  }, [releaseConnection])

  return { lines, isRunning, exitCode, taskId, run, resumeTask, stop, clear }
}
