"use client"

import { Fragment } from "react"
import { Loader2, MoreHorizontal } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useConfirm } from "@/hooks/use-confirm"
import { cn } from "@/lib/core/utils"
import { statusBadge } from "@/lib/ui/status-colors"
import type { HotcloneSource, HotcloneSourceAction } from "@/lib/hotclone/types"
import { formatRamGb, isBusySourceStatus, sourceStatusView } from "./hotclone-status"

export const REBUILD_CONFIRM =
  "Rebuild deploys a new source next to this one. When it is ready it takes over Published and this one is retired. Retired sources stay until the ranges cloned from them are deleted."

export function deleteConfirmText(source: Pick<HotcloneSource, "label" | "rangeId" | "createdByLux">): string {
  if (!source.createdByLux) {
    return `Delete source ${source.label}? This removes it from LUX only. LUX has no record of creating range ${source.rangeId}, so the range and its VMs stay in Ludus. Delete the range there if you no longer need it.`
  }
  return `Delete source ${source.label}? This destroys range ${source.rangeId} and its VMs, unless LUX can no longer confirm that it created the range.`
}

export function sourceKindLabel(source: Pick<HotcloneSource, "kind" | "blueprintId">): string {
  if (source.kind === "goad") return "GOAD"
  return source.blueprintId ? "Blueprint" : "Ludus Range"
}

export function sourceSubtitle(source: HotcloneSource): string {
  if (source.kind === "blueprint") return source.blueprintId ?? "Ludus Range"
  const ext = source.goadExtensions.length > 0 ? source.goadExtensions.join(", ") : "no extensions"
  return `${source.goadLab ?? "GOAD"} · ${ext}`
}

/** Which row actions a source allows (spec §5.4). `readOnly` disables every change. */
export function sourceActionState(source: HotcloneSource, readOnly: boolean) {
  const s = source.status
  const hasJob = !!source.activeJobId
  const live = !readOnly && s !== "deleting"
  const dependents = source.dependentCount ?? 0
  const canRebuild = source.kind === "goad" || Boolean(source.blueprintId)
  return {
    start: live && s === "stopped" && !hasJob,
    stop: live && (s === "ready" || s === "degraded") && !hasJob,
    recheck: live,
    heal: live && s === "degraded" && !hasJob,
    rebuild: live && canRebuild && ["ready", "stopped", "degraded", "error"].includes(s) && source.retiredAt === null,
    delete: live && !hasJob && dependents === 0,
    deleteBlockedReason:
      dependents > 0 ? `${dependents} range${dependents === 1 ? "" : "s"} still depend on this source.` : null,
    publish: !readOnly && (source.published || (s === "ready" && source.retiredAt === null)),
  }
}

interface SourceTableProps {
  sources: HotcloneSource[]
  /** Impersonating: every change is disabled. */
  readOnly: boolean
  /** Source IDs with a request in flight. */
  pendingIds?: ReadonlySet<string>
  onDetails: (source: HotcloneSource) => void
  onPublishedChange: (source: HotcloneSource, published: boolean) => void
  onAction: (source: HotcloneSource, action: HotcloneSourceAction) => void
  onDelete: (source: HotcloneSource) => void
}

const COLUMNS = ["Source", "Range", "Status", "Size", "Clones", "Published", "Actions"] as const

export function SourceTable({
  sources,
  readOnly,
  pendingIds,
  onDetails,
  onPublishedChange,
  onAction,
  onDelete,
}: SourceTableProps) {
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()

  if (sources.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
        No Hot Clone sources yet. Create one from a blueprint or a GOAD lab.
      </p>
    )
  }

  return (
    <TooltipProvider delayDuration={200}>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full min-w-[56rem] text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/30 text-left">
              {COLUMNS.map((c) => (
                <th
                  key={c}
                  scope="col"
                  className={cn("px-3 py-2 text-xs font-medium text-muted-foreground", c === "Actions" && "text-right")}
                >
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sources.map((source) => {
              const view = sourceStatusView(source.status)
              const allowed = sourceActionState(source, readOnly)
              const working = isBusySourceStatus(source.status) || !!source.activeJobId
              const pending = pendingIds?.has(source.id) ?? false
              const scope = `hotclone-source:${source.id}`
              return (
                <Fragment key={source.id}>
                  <tr className="border-b border-border last:border-b-0 align-top">
                    <td className="px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="text-left font-medium hover:text-primary"
                          onClick={() => onDetails(source)}
                        >
                          {source.label}
                        </button>
                        <Badge variant="outline" className="text-[11px]">
                          {sourceKindLabel(source)}
                        </Badge>
                      </div>
                      {source.kind === "goad" || source.blueprintId ? (
                        <p className="mt-0.5 font-mono text-xs text-muted-foreground">{sourceSubtitle(source)}</p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2.5">
                      <span className="font-mono text-xs">{source.rangeId}</span>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {source.generation > 1 ? (
                          <span className="text-xs text-muted-foreground">gen {source.generation}</span>
                        ) : null}
                        {source.retiredAt !== null ? (
                          <Badge variant="outline" className={statusBadge("neutral")}>
                            Retired
                          </Badge>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge variant="outline" className={statusBadge(view.kind)}>
                        {working ? <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden /> : null}
                        {view.label}
                      </Badge>
                      {source.statusDetail ? (
                        <p className="mt-1 max-w-xs text-xs text-muted-foreground">{source.statusDetail}</p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      {source.vmCount} VM{source.vmCount === 1 ? "" : "s"}
                      <div className="text-muted-foreground">{formatRamGb(source.ramMb)} GB RAM</div>
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      {source.dependentCount === null ? "—" : source.dependentCount} in use
                      <div className="text-muted-foreground">{source.cloneCount} total</div>
                    </td>
                    <td className="px-3 py-2.5">
                      <Switch
                        checked={source.published}
                        onCheckedChange={(v) => onPublishedChange(source, v)}
                        disabled={!allowed.publish || pending}
                        aria-label={`Published: ${source.label}`}
                      />
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Actions for ${source.label}`}
                            disabled={pending}
                          >
                            {pending ? <Loader2 className="animate-spin" aria-hidden /> : <MoreHorizontal aria-hidden />}
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => onDetails(source)}>Details</DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem disabled={!allowed.start} onSelect={() => onAction(source, "start")}>
                            Start
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={!allowed.stop} onSelect={() => onAction(source, "stop")}>
                            Stop
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={!allowed.recheck} onSelect={() => onAction(source, "recheck")}>
                            Recheck
                          </DropdownMenuItem>
                          {source.status === "degraded" ? (
                            <DropdownMenuItem disabled={!allowed.heal} onSelect={() => onAction(source, "heal")}>
                              Resume paused VMs
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem
                            disabled={!allowed.rebuild}
                            onSelect={() => confirm(REBUILD_CONFIRM, () => onAction(source, "rebuild"), scope)}
                          >
                            Rebuild
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          {allowed.deleteBlockedReason ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <div>
                                  <DropdownMenuItem disabled className="text-destructive">
                                    Delete
                                  </DropdownMenuItem>
                                </div>
                              </TooltipTrigger>
                              <TooltipContent side="left">{allowed.deleteBlockedReason}</TooltipContent>
                            </Tooltip>
                          ) : (
                            <DropdownMenuItem
                              disabled={!allowed.delete}
                              className="text-destructive focus:text-destructive"
                              onSelect={() => confirm(deleteConfirmText(source), () => onDelete(source), scope)}
                            >
                              Delete
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </td>
                  </tr>
                  {pendingAction?.key === scope ? (
                    <tr className="border-b border-border">
                      <td colSpan={COLUMNS.length} className="px-3 py-2">
                        <ConfirmBar
                          pending={pendingAction}
                          scope={scope}
                          onConfirm={commitConfirm}
                          onCancel={cancelConfirm}
                        />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
    </TooltipProvider>
  )
}
