"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import type { GoadTaskForCorrelation } from "@/lib/goad/goad-deploy-history-correlation"
import type { LogHistoryEntry } from "@/lib/core/types"
import { loadDeployHistoryLines, resolveDeployHistoryRow } from "@/lib/logs/deploy-history-log"
import { useToast } from "@/hooks/use-toast"

/**
 * Selected row of the deploy history list and its stored log. Clears when the
 * range changes, and a slow response for an earlier row is dropped.
 */
export function useDeployHistoryLog(
  rangeId: string | null,
  entries: LogHistoryEntry[],
  tasks: GoadTaskForCorrelation[] | undefined,
) {
  const { toast } = useToast()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [lines, setLines] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const requestRef = useRef(0)

  const clear = useCallback(() => {
    requestRef.current++
    setSelectedId(null)
    setLines([])
    setLoading(false)
  }, [])

  useEffect(() => {
    clear()
  }, [rangeId, clear])

  const select = useCallback(
    async (logId: string) => {
      const request = ++requestRef.current
      setSelectedId(logId)
      setLines([])
      setLoading(true)
      const result = await loadDeployHistoryLines({
        rangeId: rangeId ?? "",
        ...resolveDeployHistoryRow(logId, entries, tasks ?? []),
      }).catch((err: unknown) => ({
        lines: [],
        error: err instanceof Error ? err.message : "Could not load this log",
      }))
      if (requestRef.current !== request) return
      if (result.error) {
        toast({ variant: "destructive", title: "Failed to load log", description: result.error })
      }
      setLines(result.lines)
      setLoading(false)
    },
    [rangeId, entries, tasks, toast],
  )

  return { selectedId, lines, loading, select, clear }
}
