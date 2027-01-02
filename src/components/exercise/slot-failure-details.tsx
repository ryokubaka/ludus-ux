"use client"

import { useState } from "react"
import { Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/core/utils"
import type { SlotDeployReport } from "@/lib/exercise/deploy-failures"
import { formatActionDateTime, formatDurationShort } from "@/lib/exercise/format-time"
import { statusSurface } from "@/lib/ui/status-colors"

/** Why a team's range is in the Error state: what LUX recorded, then the failed deploy's own account. */
export function SlotFailureDetails({
  exerciseId,
  slotId,
  lastError,
}: {
  exerciseId: string
  slotId: string
  lastError: string | null
}) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [report, setReport] = useState<SlotDeployReport | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function load() {
    setLoading(true)
    setError(null)
    const res = await fetch(
      `/api/exercise/${encodeURIComponent(exerciseId)}/slots/${encodeURIComponent(slotId)}/deploy-log`,
      { cache: "no-store" },
    ).catch(() => null)
    const data = (await res?.json().catch(() => null)) as (SlotDeployReport & { error?: string }) | null
    if (res?.ok && data) setReport(data)
    else setError(data?.error || "Could not read the deploy log.")
    setLoading(false)
  }

  function toggle() {
    if (!open) void load()
    setOpen(!open)
  }

  const deploy = report?.deploy
  return (
    <div className={cn("space-y-2 rounded-md border p-3 text-sm", statusSurface("error"))}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-foreground">{lastError || "This range has a problem."}</p>
        <Button type="button" size="sm" variant="outline" aria-expanded={open} onClick={toggle}>
          {open ? "Hide details" : "What failed?"}
        </Button>
      </div>
      {open && (
        <div className="space-y-2 text-foreground">
          {loading && (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading the deploy log…
            </p>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
          {!loading && report && (
            <>
              {deploy && (
                <p className="text-xs text-muted-foreground">
                  Deploy started {formatActionDateTime(deploy.startedAt)}
                  {deploy.endedAt != null && ` · ended ${formatActionDateTime(deploy.endedAt)}`}
                  {deploy.startedAt != null &&
                    deploy.endedAt != null &&
                    ` · ran ${formatDurationShort(deploy.endedAt - deploy.startedAt)}`}
                </p>
              )}
              {report.note && <p className="text-xs text-muted-foreground">{report.note}</p>}
              {report.failures.length > 0 ? (
                <ul className="divide-y divide-border rounded-md border border-border bg-background">
                  {report.failures.map((failure, index) => (
                    <li key={`${failure.host}-${index}`} className="space-y-1 px-3 py-2">
                      <p className="text-xs font-medium">
                        {[failure.host, failure.task].filter(Boolean).join(" · ") || "Deploy"}
                        {failure.unreachable && " · host unreachable"}
                      </p>
                      <p className="break-words font-mono text-xs text-muted-foreground">{failure.message}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                !report.note && (
                  <p className="text-xs text-muted-foreground">
                    No failed task is in the log. The deploy may have been stopped before it finished.
                  </p>
                )
              )}
              {report.excerpt.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-xs text-muted-foreground">
                    Last {report.excerpt.length} lines of the log
                  </summary>
                  <pre className="mt-2 max-h-80 overflow-auto rounded-md border border-border bg-background p-2 text-[11px] leading-relaxed">
                    {report.excerpt.join("\n")}
                  </pre>
                </details>
              )}
              <Button type="button" size="sm" variant="ghost" onClick={() => void load()}>
                Read again
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
