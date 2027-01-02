"use client"

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHostResources } from "@/hooks/use-host-resources"
import { cn } from "@/lib/core/utils"
import { formatByteSize } from "@/lib/proxmox/ludus-storage"
import { consolidateNodeResources } from "@/lib/proxmox/proxmox-node-metrics-parse"
import { statusText } from "@/lib/ui/status-colors"

function formatGiB(bytes: number): string {
  const gib = bytes / 1024 ** 3
  return gib >= 10 ? gib.toFixed(0) : gib.toFixed(1)
}

function pillTone(availableBytes: number | null, totalBytes: number | null, memPct: number | null): string {
  if (availableBytes == null || totalBytes == null || totalBytes <= 0) return "bg-muted-foreground"
  const availableGiB = availableBytes / 1024 ** 3
  if (availableGiB < 1 || (memPct != null && memPct >= 90)) return "bg-status-error"
  if (availableGiB < 4 || availableBytes < totalBytes * 0.15 || (memPct != null && memPct >= 75)) {
    return "bg-status-warning"
  }
  return "bg-status-success"
}

export function HostResourcesPill() {
  const { data, isError, error } = useHostResources()
  const nodes = data?.nodes ?? []
  const cluster = nodes.length > 0 ? consolidateNodeResources(nodes) : null
  const summary = data?.summary ?? null
  const availableBytes = cluster?.availableMemBytes ?? null
  const diskPct = summary?.diskPct ?? cluster?.diskPct ?? null
  const diskBytes = summary?.diskBytes ?? cluster?.diskBytes ?? null
  const maxDiskBytes = summary?.maxDiskBytes ?? cluster?.maxDiskBytes ?? null

  const label =
    availableBytes != null
      ? `${formatGiB(availableBytes)} GiB free`
      : isError
        ? "Host unavailable"
        : "Host …"

  const extras = [
    cluster?.cpuPct != null ? `CPU ${cluster.cpuPct.toFixed(0)}%` : null,
    diskPct != null ? `Disk ${diskPct.toFixed(0)}%` : null,
  ].filter((part): part is string => Boolean(part))

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="flex h-9 max-w-[16rem] items-center gap-2 rounded-md border border-border bg-background/60 px-2.5 text-xs text-foreground"
          aria-label="Ludus host resources"
        >
          <span
            className={cn("h-2 w-2 shrink-0 rounded-full", pillTone(availableBytes, cluster?.maxMemBytes ?? null, cluster?.memPct ?? null))}
            aria-hidden
          />
          <span className="truncate font-mono">{label}</span>
          {extras.length > 0 ? (
            <span className="hidden truncate text-muted-foreground lg:inline">{extras.join(" · ")}</span>
          ) : null}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="end" className="w-64 space-y-1.5 p-3 text-xs">
        <p className="font-medium text-foreground">Ludus host resources</p>
        {cluster?.memBytes != null && cluster.maxMemBytes != null ? (
          <p>
            RAM: {formatGiB(cluster.memBytes)} used · {formatGiB(cluster.availableMemBytes ?? 0)} free ·{" "}
            {formatGiB(cluster.maxMemBytes)} GiB total
          </p>
        ) : (
          <p className={statusText("warning")}>
            {error instanceof Error ? error.message : "Host memory is not available yet."}
          </p>
        )}
        <p>
          CPU: {cluster?.totalCpus != null ? `${cluster.totalCpus} cores` : "cores unknown"}
          {cluster?.cpuPct != null ? ` · ${cluster.cpuPct.toFixed(0)}% used` : ""}
        </p>
        {summary ? (
          <p>
            VMs: {summary.runningVms} running · {summary.totalVms} total
          </p>
        ) : null}
        {diskBytes != null && maxDiskBytes != null ? (
          <p>
            Storage{summary?.storages ? ` (${summary.storages.join(", ")})` : ""}: {formatByteSize(diskBytes)} used ·{" "}
            {formatByteSize(maxDiskBytes - diskBytes)} free · {formatByteSize(maxDiskBytes)} total
            {diskPct != null ? ` (${diskPct.toFixed(0)}%)` : ""}
          </p>
        ) : (
          <p className="text-muted-foreground">Storage totals are not in this sample.</p>
        )}
      </TooltipContent>
    </Tooltip>
  )
}
