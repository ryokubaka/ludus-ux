"use client"

import { useEffect, useRef, useCallback, useState, useMemo } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowDown } from "lucide-react"
import { cn } from "@/lib/core/utils"
import { LOG_PANE_WALL_CLOCK_CLASS } from "@/lib/logs/log-line-timestamp"
import { parseLogLine, LOG_VIRTUALIZE_THRESHOLD, type ParsedLogLine } from "@/lib/logs/log-line-render"
import { stripAnsi } from "@/lib/logs/strip-ansi"
import { fetchGoadTaskLogLines } from "@/lib/goad/goad-task-lines"
import { appendStreamLines } from "@/lib/logs/log-buffer"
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
  const abortRef = useRef<AbortController | null>(null)
  const filePollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  /** Bumps when the polled task changes so a late read of an older task cannot replace the new log. */
  const filePollGenRef = useRef(0)
  /** Task id for the active /api/goad/execute or …/stream connection — used to backfill exitCode from SQLite. */
  const streamTaskIdRef = useRef<string | null>(null)
  const getExtraHeadersRef = useRef(options?.getExtraHeaders)
  getExtraHeadersRef.current = options?.getExtraHeaders

  const startFilePoll = useCallback((taskIdToPoll: string) => {
    if (filePollRef.current) {
      clearInterval(filePollRef.current)
      filePollRef.current = null
    }
    const gen = ++filePollGenRef.current
    const pull = async () => {
      const next = await fetchGoadTaskLogLines(taskIdToPoll, getExtraHeadersRef.current?.() ?? {})
      if (filePollGenRef.current !== gen || next.length === 0) return
      setLines((prev) => (next.length >= prev.length ? next : prev))
    }
    void pull()
    filePollRef.current = setInterval(() => {
      void pull()
    }, 2000)
  }, [])

  const connectToStream = useCallback(async (
    url: string,
    fetchOptions: RequestInit,
    captureTaskId: boolean
  ): Promise<number | null> => {
    if (filePollRef.current) {
      clearInterval(filePollRef.current)
      filePollRef.current = null
    }
    setLines([])
    setExitCode(null)
    setIsRunning(true)
    let streamExit: number | null = null
    if (captureTaskId) {
      streamTaskIdRef.current = null
    }

    const extra = getExtraHeadersRef.current?.() ?? {}
    const merged = new Headers()
    for (const [k, v] of Object.entries(extra)) {
      if (v) merged.set(k, v)
    }
    if (fetchOptions.headers) {
      const inner = new Headers(fetchOptions.headers as HeadersInit)
      inner.forEach((v, k) => merged.set(k, v))
    }

    const taskFromUrl = url.match(/\/api\/goad\/tasks\/([^/]+)\/stream/)?.[1]
    if (taskFromUrl) startFilePoll(taskFromUrl)

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        headers: merged,
        credentials: "include",
      })
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      /** Accumulate bytes until SSE double-newline so chunk splits never drop `data:` lines. */
      let sseCarry = ""

      const dispatchPayload = (line: string) => {
        // Capture task ID emitted by the execute route
        if (captureTaskId && line.startsWith("[TASKID] ")) {
          const tid = line.slice(9).trim()
          streamTaskIdRef.current = tid
          setTaskId(tid)
          startFilePoll(tid)
          return // hide [TASKID] lines from display
        }
        if (line.startsWith("[EXIT] ")) {
          const matched = line.match(/code (-?\d+)/)?.[1]
          const code = matched == null ? Number.NaN : parseInt(matched, 10)
          streamExit = Number.isNaN(code) ? null : code
          if (streamExit !== null) setExitCode(streamExit)
        }
        // The task file poll owns the pane. A buffered stream would append the same lines later.
        if (filePollRef.current) return
        setLines((prev) => appendStreamLines(prev, line))
      }

      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          sseCarry += decoder.decode()
          if (sseCarry.includes("\n\n")) {
            const tailBlocks = sseCarry.split("\n\n")
            sseCarry = tailBlocks.pop() ?? ""
            for (const block of tailBlocks) {
              for (const raw of block.split("\n")) {
                if (raw.startsWith("data: ")) dispatchPayload(raw.slice(6))
                else if (raw.startsWith("data:")) dispatchPayload(raw.slice(5))
              }
            }
          }
          // Trailing fragment after final chunk often has no closing "\n\n" — still dispatch.
          if (sseCarry.trim()) {
            for (const raw of sseCarry.split("\n")) {
              const t = raw.trim()
              if (!t) continue
              if (t.startsWith("data: ")) dispatchPayload(t.slice(6))
              else if (t.startsWith("data:")) dispatchPayload(t.slice(5))
            }
          }
          break
        }

        sseCarry += decoder.decode(value, { stream: true })
        const blocks = sseCarry.split("\n\n")
        sseCarry = blocks.pop() ?? ""
        for (const block of blocks) {
          for (const raw of block.split("\n")) {
            if (raw.startsWith("data: ")) dispatchPayload(raw.slice(6))
            else if (raw.startsWith("data:")) dispatchPayload(raw.slice(5))
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setLines((prev) => appendStreamLines(prev, `[ERROR] ${(err as Error).message}`))
      }
    } finally {
      setIsRunning(false)
      if (streamExit === null && streamTaskIdRef.current) {
        // SSE can end while the server task is still running (proxy idle cut,
        // tab churn). Poll until terminal — do NOT return null early or callers
        // treat `null !== 0` as failure and toast while Ludus is still deploying.
        const tid = streamTaskIdRef.current
        const ex = getExtraHeadersRef.current?.() ?? {}
        const deadline = Date.now() + 24 * 60 * 60 * 1000
        while (Date.now() < deadline) {
          try {
            const res = await fetch(`/api/goad/tasks/${encodeURIComponent(tid)}`, {
              credentials: "include",
              headers: { ...ex },
            })
            if (res.ok) {
              const task = (await res.json()) as { status?: string; exitCode?: number }
              if (task.status === "running") {
                await new Promise((r) => setTimeout(r, 3_000))
                continue
              }
              if (typeof task.exitCode === "number") {
                streamExit = task.exitCode
                setExitCode(task.exitCode)
              } else {
                streamExit = task.status === "success" || task.status === "completed" ? 0 : 1
                setExitCode(streamExit)
              }
              break
            }
          } catch {
            /* ignore one poll */
          }
          await new Promise((r) => setTimeout(r, 3_000))
        }
      }
    }
    if (filePollRef.current) {
      clearInterval(filePollRef.current)
      filePollRef.current = null
    }
    return streamExit
  }, [startFilePoll])

  const resumeTask = useCallback(async (tid: string) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    streamTaskIdRef.current = tid
    setTaskId(tid)

    return connectToStream(
      `/api/goad/tasks/${tid}/stream`,
      { signal: controller.signal },
      false
    )
  }, [connectToStream])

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
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setTaskId(null)

    return connectToStream(
      "/api/goad/execute",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          args,
          instanceId,
          impersonateAs,
          rangeId,
          ...(ludusDeployTags && ludusDeployTags.length > 0 ? { ludusDeployTags } : {}),
          ...(workspaceConfigYaml?.trim() ? { workspaceConfigYaml } : {}),
          ...(ludusOnlyRoles && ludusOnlyRoles.length > 0 ? { ludusOnlyRoles } : {}),
          ...(hotcloneOperator ? { hotcloneOperator: true } : {}),
        }),
        signal: controller.signal,
      },
      true
    )
  }, [connectToStream])

  const stop = useCallback(async (opts?: { asError?: boolean }) => {
    // Capture current taskId before any state updates
    const tid = taskId
    if (tid) {
      // Ask the server to kill the SSH/ansible process. This works even when
      // the original SSE connection (execute route) has already disconnected,
      // e.g. after sign-out/back-in + resume.
      try {
        const extra = getExtraHeadersRef.current?.() ?? {}
        await fetch(`/api/goad/tasks/${tid}/stop`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", ...extra },
          body: JSON.stringify({ asError: opts?.asError === true }),
        })
      } catch {
        // Best-effort; continue to tear down the client side regardless
      }
    }
    abortRef.current?.abort()
    setIsRunning(false)
  }, [taskId])

  const clear = useCallback(() => {
    abortRef.current?.abort()
    streamTaskIdRef.current = null
    setLines([])
    setExitCode(null)
    setTaskId(null)
    setIsRunning(false)
  }, [])

  return { lines, isRunning, exitCode, taskId, run, resumeTask, stop, clear }
}
