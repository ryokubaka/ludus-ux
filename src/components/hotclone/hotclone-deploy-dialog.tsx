"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { JobLogPanel } from "@/components/hotclone/job-log-panel"
import { useHotcloneJob } from "@/hooks/use-hotclone-job"
import { startDeploy } from "@/lib/hotclone/client"
import type { HotcloneDeployRequest, HotcloneJob } from "@/lib/hotclone/types"
import { cn } from "@/lib/core/utils"
import { useRange } from "@/lib/range/range-context"
import { statusSurface } from "@/lib/ui/status-colors"

export function describeDeployTarget(request: HotcloneDeployRequest | null): string {
  if (!request) return ""
  return request.target.mode === "new"
    ? `Clones into the new range ${request.target.rangeId}.`
    : `Clones into the range ${request.target.rangeId}.`
}

interface StartState {
  request: HotcloneDeployRequest
  jobId: string | null
  error: string | null
}

/**
 * Starts one deploy for `request` (once per request object) and follows its job.
 * The dialog wraps this; the GOAD wizard renders it inline in its terminal area.
 */
export function HotcloneDeployProgress({
  request,
  onSucceeded,
  onRangeReady,
  redirectToDashboardOnClone = true,
  onClose,
}: {
  request: HotcloneDeployRequest
  onSucceeded: (job: HotcloneJob) => void
  /** Called once the target range exists and step 5 (`clone`) starts. */
  onRangeReady?: (job: HotcloneJob) => void
  /** Default true: once step 5 (`clone`) starts, selects the new range and navigates to `/`. */
  redirectToDashboardOnClone?: boolean
  /** Inline use: renders a Close button once the deploy is no longer running. */
  onClose?: () => void
}) {
  const router = useRouter()
  const { selectRange, refreshRanges } = useRange()
  const [state, setState] = useState<StartState>({ request, jobId: null, error: null })
  const startedRef = useRef<HotcloneDeployRequest | null>(null)
  const succeededRef = useRef<string | null>(null)
  const rangeReadyRef = useRef<string | null>(null)
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  // A new request object starts a new deploy.
  if (state.request !== request) {
    setState({ request, jobId: null, error: null })
  }

  useEffect(() => {
    if (startedRef.current === request) return
    startedRef.current = request
    startDeploy(request).then(
      (res) => {
        if (startedRef.current !== request) return
        setState({ request, jobId: res.jobId, error: null })
      },
      (err: unknown) => {
        if (startedRef.current !== request) return
        setState({ request, jobId: null, error: err instanceof Error ? err.message : String(err) })
      },
    )
  }, [request])

  const jobId = state.request === request ? state.jobId : null
  const startError = state.request === request ? state.error : null
  const { job, steps, active, error: streamError, cancel } = useHotcloneJob(jobId)

  const reachedCloneStep = useMemo(() => {
    if (!job?.targetRangeId) return false
    if ((job.stepIndex ?? 0) >= 5 || job.step === "clone") return true
    return steps.some((s, idx) => idx >= 4 && (s.state === "running" || s.state === "done"))
  }, [job, steps])

  useEffect(() => {
    if (!job || !active || !reachedCloneStep || !job.targetRangeId) return
    if (rangeReadyRef.current === job.id) return
    rangeReadyRef.current = job.id
    if (onRangeReady) {
      onRangeReady(job)
      return
    }
    if (redirectToDashboardOnClone) {
      selectRange(job.targetRangeId)
      void refreshRanges()
      router.push("/")
    }
  }, [active, job, onRangeReady, reachedCloneStep, redirectToDashboardOnClone, refreshRanges, router, selectRange])

  useEffect(() => {
    if (!job || job.status !== "succeeded" || succeededRef.current === job.id) return
    succeededRef.current = job.id
    onSucceeded(job)
  }, [job, onSucceeded])

  const starting = !jobId && !startError
  const running = starting || active || (job != null && (job.status === "queued" || job.status === "running" || job.status === "rolling_back"))

  const handleCancel = async () => {
    setConfirmingCancel(false)
    setCancelling(true)
    try {
      await cancel()
    } finally {
      setCancelling(false)
    }
  }

  return (
    <div className="space-y-3">
      {startError ? (
        <p className="text-sm text-destructive">{startError}</p>
      ) : starting ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          Starting the deploy…
        </p>
      ) : jobId ? (
        <JobLogPanel jobId={jobId} />
      ) : null}

      {streamError && <p className="text-sm text-destructive">{streamError}</p>}

      {job?.status === "rolled_back" && (
        <p className="text-sm text-destructive">
          The deploy failed and was rolled back.{job.error ? ` ${job.error}` : ""}
        </p>
      )}
      {job?.status === "failed" && (
        <p className="text-sm text-destructive">The deploy failed.{job.error ? ` ${job.error}` : ""}</p>
      )}
      {job?.status === "rollback_failed" && (
        <div className={cn("rounded-md border p-3 text-sm", statusSurface("error"), "text-foreground")}>
          <p>{job.error ?? "The deploy failed and its cleanup did not finish."}</p>
          <p className="mt-1">Ask an administrator to check Administration → Hot Clones.</p>
        </div>
      )}
      {job?.status === "cancelled" && <p className="text-sm text-muted-foreground">The deploy was cancelled.</p>}

      {confirmingCancel && (
        <div className={cn("flex flex-wrap items-center gap-3 rounded-md border px-3 py-2", statusSurface("warning"), "text-foreground")}>
          <span className="min-w-0 flex-1 text-xs">Cancel removes the cloned VMs and, for a new range, the range.</span>
          <Button size="sm" variant="outline" onClick={() => void handleCancel()}>
            Confirm cancel
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirmingCancel(false)}>
            Keep deploying
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {running && !starting && (
          <span className="mr-auto text-xs text-muted-foreground">The deploy continues on the server.</span>
        )}
        {jobId && active && !job?.cancelRequested && (
          <Button variant="outline" size="sm" disabled={cancelling || confirmingCancel} onClick={() => setConfirmingCancel(true)}>
            {cancelling && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            Cancel deploy
          </Button>
        )}
        {onClose && !running && (
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        )}
      </div>
    </div>
  )
}

export interface HotcloneDeployDialogProps {
  /** Null keeps the dialog closed and starts nothing. */
  request: HotcloneDeployRequest | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onSucceeded: (job: HotcloneJob) => void
}

/** "Deploying from Hot Clone" progress dialog (spec §6.3). Closing it does not cancel the deploy. */
export function HotcloneDeployDialog({ request, open, onOpenChange, onSucceeded }: HotcloneDeployDialogProps) {
  return (
    <Dialog open={open && request != null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Deploying from Hot Clone</DialogTitle>
          <DialogDescription>
            {describeDeployTarget(request)} Closing this dialog does not cancel the deploy.
          </DialogDescription>
        </DialogHeader>
        {request && (
          <HotcloneDeployProgress request={request} onSucceeded={onSucceeded} />
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
