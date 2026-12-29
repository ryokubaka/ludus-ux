"use client"

import { useState, useRef, useCallback, useEffect } from "react"
import { ludusApi } from "@/lib/ui/api"
import { appendStreamLines } from "@/lib/logs/log-buffer"
import { formatStreamWallHms } from "@/lib/logs/log-line-timestamp"
import { startRangeLogPoller } from "@/lib/logs/range-log-poller"

const POLL_INTERVAL_MS = 5000

interface UseDeployLogsOptions {
  onComplete?: () => void
}

export function useDeployLogs(options: UseDeployLogsOptions = {}) {
  const [lines, setLines] = useState<string[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [rangeState, setRangeState] = useState<string | null>(null)
  const stopPollerRef = useRef<(() => void) | null>(null)
  const onCompleteRef = useRef(options.onComplete)
  useEffect(() => {
    onCompleteRef.current = options.onComplete
  }, [options.onComplete])

  const stopStreaming = useCallback(() => {
    stopPollerRef.current?.()
    stopPollerRef.current = null
    setIsStreaming(false)
  }, [])

  // Stop polling when the component that owns this hook unmounts
  useEffect(() => () => stopStreaming(), [stopStreaming])

  const clearLogs = useCallback(() => {
    setLines([])
    setRangeState(null)
  }, [])

  const startStreaming = useCallback((rangeId?: string) => {
    stopStreaming()
    clearLogs()
    const rid = rangeId?.trim()
    if (!rid) return
    setIsStreaming(true)
    stopPollerRef.current = startRangeLogPoller({
      intervalMs: POLL_INTERVAL_MS,
      isHidden: () => document.hidden,
      read: async () => {
        const [logs, range] = await Promise.all([ludusApi.getRangeLogs(rid), ludusApi.getRangeStatus(rid)])
        return {
          text: logs.data ? (logs.data as { result?: string }).result ?? "" : null,
          state: (range.data as { rangeState?: string } | null)?.rangeState ?? null,
        }
      },
      onLines: (fresh) => {
        // Lines from one poll share a timestamp, at most one interval late.
        const ts = formatStreamWallHms()
        setLines((prev) => appendStreamLines(prev, fresh.map((l) => `[${ts}] ${l}`)))
      },
      onState: setRangeState,
      onDone: () => {
        stopPollerRef.current = null
        setIsStreaming(false)
        onCompleteRef.current?.()
      },
    })
  }, [stopStreaming, clearLogs])

  return { lines, isStreaming, rangeState, startStreaming, stopStreaming, clearLogs }
}
