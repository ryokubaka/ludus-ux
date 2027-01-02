"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { AlertTriangle, CheckCircle2, Circle, Loader2, MinusCircle, X, XCircle } from "lucide-react"
import { JOBS_CHANGED, api, errorText, exerciseApi } from "@/components/exercise/platform/client"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/core/utils"
import { isJobActive, type ExerciseJob, type ExerciseJobStep } from "@/lib/exercise/platform/types"
import { statusIcon, statusSurface } from "@/lib/ui/status-colors"
import { useVisibleInterval } from "@/lib/ui/use-visible-interval"

const DISMISSED = "lux-exercise-dismissed-jobs"
const RECENT_MS = 24 * 3_600_000

function readDismissed(): string[] {
  try {
    return JSON.parse(localStorage.getItem(DISMISSED) || "[]") as string[]
  } catch {
    return []
  }
}

function StepIcon({ step }: { step: ExerciseJobStep }) {
  const c = "mt-0.5 h-4 w-4 shrink-0"
  if (step.status === "running") return <Loader2 className={cn(c, "animate-spin", statusIcon("info"))} />
  if (step.status === "failed") return <XCircle className={cn(c, statusIcon("error"))} />
  if (step.status === "skipped") return <MinusCircle className={cn(c, "text-muted-foreground")} />
  if (step.status === "done") return step.warning ? <AlertTriangle className={cn(c, statusIcon("warning"))} /> : <CheckCircle2 className={cn(c, statusIcon("success"))} />
  return <Circle className={cn(c, "text-muted-foreground/50")} />
}

const STATUS_TEXT: Record<ExerciseJob["status"], string> = {
  queued: "Queued",
  running: "Running",
  succeeded: "Finished",
  failed: "Failed",
  cancelled: "Cancelled",
}

/** Progress of background jobs. `onSettled` runs when one ends. */
export function JobsPanel({ exerciseId, onSettled }: { exerciseId: string; onSettled: () => void }) {
  const url = exerciseApi(exerciseId, "jobs")
  const [jobs, setJobs] = useState<ExerciseJob[]>([])
  const [dismissed, setDismissed] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const seen = useRef<string | null>(null)
  const settled = useRef(onSettled)
  useEffect(() => {
    settled.current = onSettled
  }, [onSettled])

  const load = useCallback(async () => {
    const { jobs: next } = await api<{ jobs: ExerciseJob[] }>(url)
    const key = next.map((j) => `${j.id}:${j.status}:${j.steps.filter((s) => s.status === "done" || s.status === "failed").length}`).join("|")
    if (seen.current !== null && seen.current !== key) settled.current()
    seen.current = key
    setJobs(next)
  }, [url])

  useEffect(() => {
    setDismissed(readDismissed())
    const refresh = () => void load().catch(() => null)
    refresh()
    window.addEventListener(JOBS_CHANGED, refresh)
    return () => window.removeEventListener(JOBS_CHANGED, refresh)
  }, [load])

  const active = jobs.some(isJobActive)
  useVisibleInterval(load, active ? 2_000 : 15_000)

  async function act(target: string, body: unknown) {
    setError(null)
    try {
      await api(target, "POST", body)
      await load()
    } catch (err) {
      setError(errorText(err))
    }
  }

  function dismiss(id: string) {
    const next = [...dismissed, id].slice(-100)
    setDismissed(next)
    localStorage.setItem(DISMISSED, JSON.stringify(next))
  }

  const shown = jobs
    .filter((j, i) => {
      if (isJobActive(j)) return true
      if (dismissed.includes(j.id)) return false
      // A newer job of the same kind replaces an older result.
      if (j.kind !== "post_clone" && jobs.slice(0, i).some((n) => n.kind === j.kind)) return false
      if (j.kind === "post_clone" && jobs.slice(0, i).some((n) => n.title === j.title)) return false
      return j.status === "failed" || Date.now() - (j.endedAt ?? 0) < RECENT_MS
    })
    .slice(0, 4)
  if (shown.length === 0 && !error) return null

  return (
    <div className="space-y-2" aria-live="polite">
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {shown.map((job) => {
        const done = job.steps.filter((s) => s.status !== "pending" && s.status !== "running").length
        const running = isJobActive(job)
        const warnings = Array.isArray(job.result?.warnings) ? (job.result.warnings as string[]) : []
        const stuckClose = job.kind === "close" && job.status === "failed" && job.steps.some((s) => s.key.startsWith("team:") && s.status === "failed") && !job.steps.some((s) => s.label.startsWith("Reset "))
        return (
          <section key={job.id} aria-label={job.title} className="space-y-2 rounded-md border border-border bg-card px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium">
                {job.title} <span className="font-normal text-muted-foreground">· {job.cancelRequested && running ? "Cancelling" : STATUS_TEXT[job.status]} · {done} of {job.steps.length}</span>
              </p>
              <div className="flex gap-1">
                {running && (
                  <Button type="button" size="sm" variant="ghost" disabled={job.cancelRequested} onClick={() => void act(url, { action: "cancel", jobId: job.id })}>
                    Cancel
                  </Button>
                )}
                {(job.status === "failed" || job.status === "cancelled") && (
                  <Button type="button" size="sm" variant="outline" onClick={() => void act(url, { action: "retry", jobId: job.id })}>
                    Retry
                  </Button>
                )}
                {stuckClose && (
                  <Button type="button" size="sm" variant="ghost" onClick={() => void act(exerciseApi(exerciseId, "close"), { action: "finish_without_failed" })}>
                    Skip failed teams
                  </Button>
                )}
                {!running && (
                  <Button type="button" size="icon-sm" variant="ghost" aria-label={`Dismiss ${job.title}`} onClick={() => dismiss(job.id)}>
                    <X />
                  </Button>
                )}
              </div>
            </div>
            {running && (
              <div className="h-1.5 overflow-hidden rounded bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={job.steps.length} aria-valuenow={done}>
                <div className="h-full bg-primary transition-all" style={{ width: `${(100 * done) / Math.max(1, job.steps.length)}%` }} />
              </div>
            )}
            {warnings.map((w) => (
              <p key={w} className={cn("rounded-md border px-3 py-2 text-xs", statusSurface("warning"), "text-foreground")}>
                {w}
              </p>
            ))}
            <ul className="space-y-1">
              {job.steps.map((s) => (
                <li key={s.key} className="flex gap-2 text-sm">
                  <StepIcon step={s} />
                  <span className="min-w-0 break-words">
                    {s.label}
                    {s.detail && " "}{s.detail && <span className={cn("ml-1 text-xs", s.status === "failed" ? "text-destructive" : "text-muted-foreground")}>{s.detail}</span>}
                  </span>
                </li>
              ))}
            </ul>
            {job.error && !job.steps.some((s) => s.status === "failed") && <p className="text-sm text-destructive">{job.error}</p>}
          </section>
        )
      })}
    </div>
  )
}
