"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { HotcloneClientError, cancelJob, getJob, jobStreamUrl } from "@/lib/hotclone/client"
import {
  applyStatusToJob,
  applyStepFrame,
  finalizeStepRows,
  initialStepRows,
  isTerminalJobStatus,
  mergeStepRows,
  parseJobStreamFrame,
  stepRowsFromJob,
  type HotcloneStepRow,
} from "@/lib/hotclone/job-stream-parse"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"
import type { HotcloneJob } from "@/lib/hotclone/types"

export interface UseHotcloneJobResult {
  job: HotcloneJob | null
  /** Log lines only: blank lines and control frames removed. */
  lines: string[]
  steps: HotcloneStepRow[]
  active: boolean
  error: string | null
  cancel(): Promise<void>
}

const FLUSH_MS = 100
const POLL_MS = 5_000
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]

/** The job does not exist or the caller may not see it. Polling and reconnecting stop. */
function isGone(err: unknown): boolean {
  return err instanceof HotcloneClientError && err.status === 404
}

/**
 * Live view of one Hot Clone job (spec §6.1). The SSE stream replays every
 * stored line on connect, then streams new ones. While the stream is down the
 * job record is polled every 5 s, and the stream reconnects with backoff for
 * as long as the job is active.
 */
export function useHotcloneJob(jobId: string | null): UseHotcloneJobResult {
  const scopeTag = useEffectiveScopeTag()
  const queryClient = useQueryClient()

  const [lines, setLines] = useState<string[]>([])
  const [streamSteps, setStreamSteps] = useState<HotcloneStepRow[]>([])
  const [streamOpen, setStreamOpen] = useState(false)
  const [streamError, setStreamError] = useState<string | null>(null)
  // Reconnect counter, tied to its job so a new job never starts mid-backoff.
  const [retry, setRetry] = useState<{ jobId: string | null; n: number }>({ jobId: null, n: 0 })
  const attempt = retry.jobId === jobId ? retry.n : 0
  // Connections lost since the last one that opened. Drives the backoff.
  const failuresRef = useRef(0)

  const jobKey = useMemo(() => queryKeys.hotcloneJob(scopeTag, jobId ?? ""), [scopeTag, jobId])

  const jobQuery = useQuery({
    queryKey: jobKey,
    queryFn: async () => (await getJob(jobId as string)).job,
    enabled: !!jobId,
    staleTime: 0,
    refetchInterval: (query) => {
      const data = query.state.data as HotcloneJob | undefined
      if (data && isTerminalJobStatus(data.status)) return false
      if (isGone(query.state.error)) return false
      return streamOpen ? false : POLL_MS
    },
  })

  const job = jobId ? (jobQuery.data ?? null) : null
  const terminal = !!job && isTerminalJobStatus(job.status)
  const gone = isGone(jobQuery.error)
  const active = !!jobId && !terminal && !gone

  // Refs read inside EventSource callbacks.
  const kindRef = useRef<string | null>(null)
  const terminalRef = useRef(false)
  const jobKind = job?.kind ?? null
  const finished = terminal || gone
  useEffect(() => {
    kindRef.current = jobKind
    terminalRef.current = finished
  }, [jobKind, finished])

  // Reset when the job changes.
  useEffect(() => {
    setLines([])
    setStreamSteps([])
    setStreamError(null)
    setStreamOpen(false)
    failuresRef.current = 0
  }, [jobId])

  useEffect(() => {
    if (!jobId) return
    if (terminalRef.current && attempt > 0) return

    let closed = false
    let exited = false
    let buffer: string[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    let retryTimer: ReturnType<typeof setTimeout> | null = null

    const flush = () => {
      flushTimer = null
      if (buffer.length === 0) return
      const batch = buffer
      buffer = []
      setLines((prev) => prev.concat(batch))
    }
    const queueLine = (line: string) => {
      buffer.push(line)
      if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS)
    }

    const invalidateLists = () => {
      void queryClient.invalidateQueries({ queryKey: jobKey })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneDeploys(scopeTag), exact: false })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneSources(scopeTag), exact: false })
    }

    const es = new EventSource(jobStreamUrl(jobId))

    es.onopen = () => {
      if (closed) return
      failuresRef.current = 0
      // The server replays the whole log on every connect.
      buffer = []
      setLines([])
      setStreamSteps([])
      setStreamError(null)
      setStreamOpen(true)
    }

    es.onmessage = (event: MessageEvent<string>) => {
      if (closed) return
      const frame = parseJobStreamFrame(typeof event.data === "string" ? event.data : "")
      switch (frame.type) {
        case "line":
          queueLine(frame.line)
          return
        case "blank":
        case "ping":
          return
        case "step":
          setStreamSteps((prev) => applyStepFrame(prev, frame, kindRef.current))
          return
        case "status":
          queryClient.setQueryData<HotcloneJob | undefined>(
            jobKey,
            (old) => applyStatusToJob(old ?? null, frame) ?? old,
          )
          return
        case "exit":
          exited = true
          flush()
          queryClient.setQueryData<HotcloneJob | undefined>(
            jobKey,
            (old) => applyStatusToJob(old ?? null, frame) ?? old,
          )
          setStreamSteps((prev) => finalizeStepRows(prev, frame.status))
          closed = true
          es.close()
          setStreamOpen(false)
          invalidateLists()
          return
        case "error":
          setStreamError(frame.message)
          return
      }
    }

    es.onerror = () => {
      if (closed) return
      closed = true
      es.close()
      flush()
      setStreamOpen(false)
      if (exited || terminalRef.current) return
      const delay = BACKOFF_MS[Math.min(failuresRef.current, BACKOFF_MS.length - 1)]
      failuresRef.current += 1
      retryTimer = setTimeout(() => setRetry({ jobId, n: attempt + 1 }), delay)
    }

    return () => {
      closed = true
      es.close()
      if (flushTimer) clearTimeout(flushTimer)
      if (retryTimer) clearTimeout(retryTimer)
      buffer = []
    }
  }, [jobId, attempt, jobKey, scopeTag, queryClient])

  const steps = useMemo(() => {
    // Canonical steps for the job kind, overlaid with what the stream reported.
    // stepRowsFromJob also closes out the list once the job has ended.
    const base = mergeStepRows(initialStepRows(job?.kind), streamSteps, job?.kind)
    return job ? stepRowsFromJob(base, job) : base
  }, [streamSteps, job])

  const cancel = useCallback(async () => {
    if (!jobId) return
    const res = await cancelJob(jobId)
    queryClient.setQueryData(jobKey, res.job)
  }, [jobId, jobKey, queryClient])

  const queryError = jobQuery.error instanceof Error ? jobQuery.error.message : null

  return {
    job,
    lines,
    steps,
    active,
    error: streamError ?? queryError,
    cancel,
  }
}
