"use client"

import { useEffect, useState } from "react"
import { Check, Circle, Clock, Loader2, Minus, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { LogViewerCompound } from "@/components/range/log-viewer"
import { useHotcloneJob } from "@/hooks/use-hotclone-job"
import { cn } from "@/lib/core/utils"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import type { HotcloneStepRow, HotcloneStepRowState } from "@/lib/hotclone/job-stream-parse"
import { jobKindLabel, jobStatusView, stepLabel } from "./hotclone-status"

interface JobLogPanelProps {
  jobId: string
  className?: string
}

function StepIcon({ state }: { state: HotcloneStepRowState }) {
  switch (state) {
    case "running":
      return <Loader2 className={cn("h-3.5 w-3.5 animate-spin", statusText("info"))} aria-hidden />
    case "done":
      return <Check className={cn("h-3.5 w-3.5", statusText("success"))} aria-hidden />
    case "failed":
      return <X className={cn("h-3.5 w-3.5", statusText("error"))} aria-hidden />
    case "skipped":
      return <Minus className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
    default:
      return <Circle className="h-3 w-3 text-muted-foreground/60" aria-hidden />
  }
}

const STEP_STATE_LABEL: Record<HotcloneStepRowState, string> = {
  pending: "Waiting",
  running: "Running",
  done: "Done",
  skipped: "Skipped",
  failed: "Failed",
}

function StepList({ steps }: { steps: HotcloneStepRow[] }) {
  if (steps.length === 0) return null
  return (
    <ol className="grid gap-1 sm:grid-cols-2" aria-label="Steps">
      {steps.map((row, i) => (
        <li
          key={row.step}
          className={cn(
            "flex items-center gap-2 text-xs",
            row.state === "pending" || row.state === "skipped" ? "text-muted-foreground" : "text-foreground",
          )}
        >
          <StepIcon state={row.state} />
          <span className="tabular-nums text-muted-foreground">{i + 1}.</span>
          <span className="truncate">{stepLabel(row.step)}</span>
          <span className="sr-only">{STEP_STATE_LABEL[row.state]}</span>
        </li>
      ))}
    </ol>
  )
}

function formatElapsedMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`
  return `${secs}s`
}

/** Step list and live log of one Hot Clone job (spec §6.1). */
export function JobLogPanel({ jobId, className }: JobLogPanelProps) {
  const { job, lines, steps, active, error } = useHotcloneJob(jobId)
  const status = job ? jobStatusView(job.status) : null
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!active) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active, jobId])

  const anchorMs = job ? (job.startedAt ?? job.createdAt) : null
  const endMs = active ? nowMs : (job?.endedAt ?? nowMs)
  const elapsedLabel = anchorMs != null ? formatElapsedMs(endMs - anchorMs) : null

  return (
    <div className={cn("flex min-w-0 flex-col gap-3", className)}>
      <div className="flex flex-wrap items-center gap-2">
        {job ? <span className="text-sm font-medium">{jobKindLabel(job.kind)}</span> : null}
        {job?.targetRangeId ? (
          <span className="font-mono text-xs text-muted-foreground">{job.targetRangeId}</span>
        ) : null}
        {status ? (
          <Badge variant="outline" className={statusBadge(status.kind)}>
            {active ? <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden /> : null}
            {status.label}
          </Badge>
        ) : (
          <span className="text-xs text-muted-foreground">Loading job…</span>
        )}
        {elapsedLabel ? (
          <span
            className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
            title={active ? "Elapsed deploy time" : "Total deploy duration"}
          >
            <Clock className="h-3 w-3 shrink-0" aria-hidden />
            {elapsedLabel}
          </span>
        ) : null}
        {job?.cancelRequested && active ? (
          <span className="text-xs text-muted-foreground">Cancel requested. It takes effect at the next step.</span>
        ) : null}
      </div>

      <StepList steps={steps} />

      {job?.error && !active ? (
        <p className={cn("rounded-md border px-3 py-2 text-sm", statusSurface("error"), "text-foreground")}>
          {job.error}
        </p>
      ) : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}

      <LogViewerCompound.Root
        lines={lines}
        live={active}
        liveLabel="Hot Clone job"
        maxHeight="360px"
        downloadFilename={"hotclone-" + jobId}
      >
        <LogViewerCompound.Toolbar />
        <LogViewerCompound.Search />
        <LogViewerCompound.Body />
      </LogViewerCompound.Root>
    </div>
  )
}
