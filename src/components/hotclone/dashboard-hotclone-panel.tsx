"use client"

import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useQuery } from "@tanstack/react-query"
import { CheckCircle2, Loader2, Puzzle, X, Zap } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { JobLogPanel } from "@/components/hotclone/job-log-panel"
import { isActiveJobStatus } from "@/components/hotclone/hotclone-status"
import { useHotcloneJob } from "@/hooks/use-hotclone-job"
import { cn } from "@/lib/core/utils"
import { listDeploys } from "@/lib/hotclone/client"
import { isTerminalJobStatus } from "@/lib/hotclone/job-stream-parse"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"
import { statusSurface, statusText } from "@/lib/ui/status-colors"

function ActiveHotcloneCard({
  jobId,
  onFinished,
  onDismiss,
}: {
  jobId: string
  onFinished?: () => void
  onDismiss: () => void
}) {
  const { job, active, cancel } = useHotcloneJob(jobId)
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const finishedRef = useRef<string | null>(null)

  const terminal = !!job && isTerminalJobStatus(job.status)

  useEffect(() => {
    if (!job || !terminal) return
    if (finishedRef.current === job.id) return
    finishedRef.current = job.id
    onFinished?.()
  }, [job, onFinished, terminal])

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
    <Card className="border-primary/40">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-0.5">
            <CardTitle className="flex items-center gap-2 text-base font-semibold">
              <Zap className="h-4 w-4 text-primary" aria-hidden />
              Hot Clone Deploy
            </CardTitle>
            <CardDescription>
              {active
                ? "Cloning and configuring this range on the server. Safe to refresh or navigate away."
                : job?.status === "succeeded"
                  ? "Hot Clone deploy finished. Your VMs are ready."
                  : "Hot Clone deploy ended."}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            {job?.goadInstanceId && !active && job.status === "succeeded" ? (
              <Button size="sm" variant="outline" asChild className="gap-1.5">
                <Link href={`/goad/${encodeURIComponent(job.goadInstanceId)}?tab=deploy`}>
                  <Puzzle className="h-3.5 w-3.5" aria-hidden />
                  Open GOAD Instance
                </Link>
              </Button>
            ) : null}
            {active && !job?.cancelRequested ? (
              <Button
                size="sm"
                variant="outline"
                disabled={cancelling || confirmingCancel}
                onClick={() => setConfirmingCancel(true)}
              >
                {cancelling ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                Cancel deploy
              </Button>
            ) : null}
            {!active ? (
              <Button size="sm" variant="ghost" onClick={onDismiss} aria-label="Dismiss Hot Clone panel">
                <X className="h-4 w-4" aria-hidden />
                Dismiss
              </Button>
            ) : null}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <JobLogPanel jobId={jobId} />

        {!active && job?.status === "succeeded" ? (
          <div className={cn("flex items-center gap-2 rounded-md border px-3 py-2 text-sm", statusSurface("success"), "text-foreground")}>
            <CheckCircle2 className={cn("h-4 w-4 shrink-0", statusText("success"))} aria-hidden />
            <span>Range {job.targetRangeId} is deployed and ready.</span>
          </div>
        ) : null}

        {confirmingCancel && active ? (
          <div className={cn("flex flex-wrap items-center gap-3 rounded-md border px-3 py-2", statusSurface("warning"), "text-foreground")}>
            <span className="min-w-0 flex-1 text-xs">
              Cancel removes the cloned VMs and, for a new range, the range.
            </span>
            <Button size="sm" variant="outline" onClick={() => void handleCancel()}>
              Confirm cancel
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmingCancel(false)}>
              Keep deploying
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

/**
 * Displays any in-flight Hot Clone deploy job for the selected range on the
 * dashboard, surviving page refreshes until the deploy finishes.
 */
export function DashboardHotclonePanel({
  rangeId,
  onDeployFinished,
}: {
  rangeId: string | null | undefined
  onDeployFinished?: () => void
}) {
  const scopeTag = useEffectiveScopeTag()
  const cleanRangeId = rangeId?.trim() || null
  const [watchedJobId, setWatchedJobId] = useState<string | null>(null)
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null)

  // Reset watched/dismissed state when switching ranges.
  useEffect(() => {
    setWatchedJobId(null)
    setDismissedJobId(null)
  }, [cleanRangeId])

  const deploysQuery = useQuery({
    queryKey: queryKeys.hotcloneDeploys(scopeTag, cleanRangeId),
    queryFn: () => listDeploys(5, cleanRangeId!),
    enabled: !!cleanRangeId,
    staleTime: 0,
    refetchOnMount: "always",
    refetchInterval: (query) => {
      const jobs = query.state.data?.jobs ?? []
      return jobs.some((j) => isActiveJobStatus(j.status)) ? 4_000 : false
    },
  })

  const jobs = deploysQuery.data?.jobs ?? []
  const activeJob = jobs.find((j) => isActiveJobStatus(j.status)) ?? null

  useEffect(() => {
    if (activeJob && activeJob.id !== watchedJobId) {
      setWatchedJobId(activeJob.id)
      if (dismissedJobId === activeJob.id) setDismissedJobId(null)
    }
  }, [activeJob, dismissedJobId, watchedJobId])

  const displayJobId = activeJob?.id ?? watchedJobId
  if (!cleanRangeId || !displayJobId || displayJobId === dismissedJobId) return null

  return (
    <ActiveHotcloneCard
      jobId={displayJobId}
      onFinished={onDeployFinished}
      onDismiss={() => {
        setDismissedJobId(displayJobId)
        setWatchedJobId(null)
      }}
    />
  )
}
