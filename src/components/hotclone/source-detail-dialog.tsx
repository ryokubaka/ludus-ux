"use client"

import { useState, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { getSourceDetail } from "@/lib/hotclone/client"
import type { HotcloneCompatIssue, HotcloneDisk, HotcloneJob, HotcloneNic } from "@/lib/hotclone/types"
import { cn, formatDate, timeAgo } from "@/lib/core/utils"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import {
  formatRamGb,
  isActiveJobStatus,
  isBusySourceStatus,
  jobKindLabel,
  jobStatusView,
  sourceStatusView,
} from "./hotclone-status"
import { JobLogPanel } from "./job-log-panel"
import { sourceSubtitle } from "./source-table"

interface SourceDetailDialogProps {
  sourceId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="text-sm font-semibold">{children}</h3>
}

function IssueList({ issues, kind }: { issues: HotcloneCompatIssue[]; kind: "error" | "warning" }) {
  if (issues.length === 0) return null
  return (
    <div className={cn("space-y-1 rounded-md border px-3 py-2 text-sm", statusSurface(kind), "text-foreground")}>
      <p className="font-medium">{kind === "error" ? "Blocks cloning" : "Warnings"}</p>
      <ul className="list-disc space-y-0.5 pl-5">
        {issues.map((issue, i) => (
          <li key={`${issue.code}-${issue.vm ?? ""}-${i}`}>
            {issue.vm ? <span className="font-mono text-xs">{issue.vm}: </span> : null}
            {issue.message}
          </li>
        ))}
      </ul>
    </div>
  )
}

function diskSummary(disks: HotcloneDisk[]): string {
  const real = disks.filter((d) => !d.cdrom && d.volume)
  if (real.length === 0) return "—"
  return real.map((d) => `${d.key} ${d.format}${d.backingDepth > 1 ? ` (${d.backingDepth} layers)` : ""}`).join(", ")
}

function nicSummary(nics: HotcloneNic[]): string {
  if (nics.length === 0) return "—"
  return nics.map((n) => `${n.bridge}${n.tag !== null ? `.${n.tag}` : ""} ${n.model}`).join(", ")
}

function jobDuration(job: HotcloneJob): string {
  if (!job.startedAt) return "—"
  const end = job.endedAt ?? Date.now()
  const secs = Math.max(0, Math.round((end - job.startedAt) / 1000))
  if (secs < 60) return `${secs}s`
  const m = Math.floor(secs / 60)
  return m < 60 ? `${m}m ${secs % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

/** Status, compatibility, clones, jobs, and VM facts of one source (spec §6.4). */
export function SourceDetailDialog({ sourceId, open, onOpenChange }: SourceDetailDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl">
        {open && sourceId ? <SourceDetailBody sourceId={sourceId} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function SourceDetailBody({ sourceId }: { sourceId: string }) {
  const scopeTag = useEffectiveScopeTag()
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)

  const detail = useQuery({
    queryKey: queryKeys.hotcloneSource(scopeTag, sourceId),
    queryFn: () => getSourceDetail(sourceId),
    staleTime: 0,
    refetchInterval: (query) => {
      const src = query.state.data?.source
      return src && (isBusySourceStatus(src.status) || src.activeJobId) ? 5_000 : 30_000
    },
  })

  const data = detail.data
  if (!data) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Hot Clone source</DialogTitle>
          <DialogDescription>Loading the source from the Ludus host.</DialogDescription>
        </DialogHeader>
        {detail.error ? (
          <p className="text-sm text-destructive">{detail.error.message}</p>
        ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            Loading…
          </div>
        )}
      </>
    )
  }

  const { source, clones, jobs, facts } = data
  const view = sourceStatusView(source.status)
  const activeClones = clones.filter((c) => c.releasedAt === null)
  const jobId = selectedJobId ?? source.activeJobId ?? jobs[0]?.id ?? null

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex flex-wrap items-center gap-2">
          {source.label}
          <Badge variant="outline" className={statusBadge(view.kind)}>
            {view.label}
          </Badge>
          {source.published ? (
            <Badge variant="outline" className={statusBadge("info")}>
              Published
            </Badge>
          ) : null}
          {source.retiredAt !== null ? (
            <Badge variant="outline" className={statusBadge("neutral")}>
              Retired
            </Badge>
          ) : null}
        </DialogTitle>
        <DialogDescription>
          {source.kind === "goad"
            ? `GOAD ${sourceSubtitle(source)}`
            : source.blueprintId
              ? `Blueprint ${source.blueprintId}`
              : "Ludus Range"}{" "}
          · range <span className="font-mono">{source.rangeId}</span>
          {source.generation > 1 ? ` · gen ${source.generation}` : ""}
        </DialogDescription>
      </DialogHeader>

      <div className="min-w-0 space-y-5">
        <section className="space-y-2">
          {source.statusDetail ? <p className="text-sm">{source.statusDetail}</p> : null}
          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
            <dt className="text-xs text-muted-foreground">Size</dt>
            <dd>
              {source.vmCount} VM{source.vmCount === 1 ? "" : "s"}, {formatRamGb(source.ramMb)} GB RAM
            </dd>
            <dt className="text-xs text-muted-foreground">Owner</dt>
            <dd>{source.ownerUsername}</dd>
            <dt className="text-xs text-muted-foreground">Ready since</dt>
            <dd>{source.readyAt ? formatDate(new Date(source.readyAt)) : "—"}</dd>
            <dt className="text-xs text-muted-foreground">Last checked</dt>
            <dd>{source.lastCheckedAt ? timeAgo(source.lastCheckedAt) : "—"}</dd>
            <dt className="text-xs text-muted-foreground">Plugin</dt>
            <dd>{source.pluginVersion ?? "—"}</dd>
          </dl>
          {source.compat ? (
            <div className="space-y-2">
              <IssueList issues={source.compat.blockers} kind="error" />
              <IssueList issues={source.compat.warnings} kind="warning" />
            </div>
          ) : null}
        </section>

        <section className="space-y-2">
          <SectionTitle>Ranges cloned from this source</SectionTitle>
          {activeClones.length === 0 ? (
            <p className="text-sm text-muted-foreground">No range depends on this source.</p>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-left">
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Range</th>
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Owner</th>
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {activeClones.map((c) => (
                    <tr key={c.id} className="border-b border-border last:border-b-0">
                      <td className="px-3 py-1.5 font-mono text-xs">{c.targetRangeId}</td>
                      <td className="px-3 py-1.5">{c.ownerUsername}</td>
                      <td className="px-3 py-1.5 text-xs text-muted-foreground">{timeAgo(c.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {source.dependentCount === null ? (
            <p className="text-xs text-muted-foreground">The host scan for dependent clones failed. The list may be out of date.</p>
          ) : null}
        </section>

        <section className="space-y-2">
          <SectionTitle>Jobs</SectionTitle>
          {jobs.length === 0 ? (
            <p className="text-sm text-muted-foreground">This source has no jobs.</p>
          ) : (
            <>
              <div className="overflow-x-auto rounded-md border border-border">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border bg-muted/30 text-left">
                      <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Job</th>
                      <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Status</th>
                      <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">User</th>
                      <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Started</th>
                      <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Duration</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.map((j) => {
                      const jv = jobStatusView(j.status)
                      const selected = j.id === jobId
                      return (
                        <tr
                          key={j.id}
                          className={cn(
                            "cursor-pointer border-b border-border last:border-b-0 hover:bg-accent/50",
                            selected && "bg-accent",
                          )}
                          onClick={() => setSelectedJobId(j.id)}
                          aria-selected={selected}
                        >
                          <td className="px-3 py-1.5">
                            {jobKindLabel(j.kind)}
                            {j.targetRangeId ? (
                              <span className="ml-2 font-mono text-xs text-muted-foreground">{j.targetRangeId}</span>
                            ) : null}
                          </td>
                          <td className="px-3 py-1.5">
                            <Badge variant="outline" className={statusBadge(jv.kind)}>
                              {isActiveJobStatus(j.status) ? (
                                <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden />
                              ) : null}
                              {jv.label}
                            </Badge>
                          </td>
                          <td className="px-3 py-1.5">{j.username}</td>
                          <td className="px-3 py-1.5 text-xs text-muted-foreground">
                            {timeAgo(j.startedAt ?? j.createdAt)}
                          </td>
                          <td className="px-3 py-1.5 text-xs text-muted-foreground">{jobDuration(j)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {jobId ? <JobLogPanel key={jobId} jobId={jobId} /> : null}
            </>
          )}
        </section>

        <section className="space-y-2">
          <SectionTitle>VMs on the host</SectionTitle>
          {!facts || facts.vms.length === 0 ? (
            <p className="text-sm text-muted-foreground">No VM facts were collected for this source yet.</p>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full min-w-[40rem] text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-left">
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Name</th>
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">VMID</th>
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">OS</th>
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Memory</th>
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Disks</th>
                    <th scope="col" className="px-3 py-1.5 text-xs font-medium text-muted-foreground">NICs</th>
                  </tr>
                </thead>
                <tbody>
                  {facts.vms.map((vm) => (
                    <tr key={vm.vmid} className="border-b border-border last:border-b-0 align-top">
                      <td className="px-3 py-1.5 font-mono text-xs">{vm.name}</td>
                      <td className="px-3 py-1.5 font-mono text-xs">{vm.vmid}</td>
                      <td className="px-3 py-1.5 text-xs">
                        {vm.ostype}
                        {vm.status !== "running" ? (
                          <span className="ml-1 text-muted-foreground">({vm.status})</span>
                        ) : null}
                      </td>
                      <td className="px-3 py-1.5 text-xs">{formatRamGb(vm.memoryMb)} GB</td>
                      <td className="px-3 py-1.5 font-mono text-xs">{diskSummary(vm.disks)}</td>
                      <td className="px-3 py-1.5 font-mono text-xs">{nicSummary(vm.nics)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </>
  )
}
