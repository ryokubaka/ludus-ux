"use client"

import { AlertTriangle, CheckCircle2, HelpCircle } from "lucide-react"
import { useHostResources } from "@/hooks/use-host-resources"
import { cn } from "@/lib/core/utils"
import { evaluateHostCapacity, type HostCapacityStatus } from "@/lib/proxmox/host-capacity"
import { statusSurface, statusText } from "@/lib/ui/status-colors"

export interface HostCapacityBannerProps {
  requiredRamGb: number
  requiredCpus?: number
  vmCount?: number
  multiplier?: number
  label?: string
}

function toneFor(status: HostCapacityStatus): "success" | "warning" | "error" | "neutral" {
  switch (status) {
    case "ok":
      return "success"
    case "tight":
      return "warning"
    case "insufficient":
      return "error"
    case "unknown":
      return "neutral"
    default: {
      const _exhaustive: never = status
      return _exhaustive
    }
  }
}

function IconFor({ status }: { status: HostCapacityStatus }) {
  switch (status) {
    case "ok":
      return <CheckCircle2 className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("success"))} />
    case "tight":
    case "insufficient":
      return <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", statusText(status === "tight" ? "warning" : "error"))} />
    case "unknown":
      return <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
    default: {
      const _exhaustive: never = status
      return _exhaustive
    }
  }
}

export function HostCapacityBanner({
  requiredRamGb,
  requiredCpus,
  vmCount,
  multiplier,
  label,
}: HostCapacityBannerProps) {
  const { data } = useHostResources()
  const evaluation = evaluateHostCapacity(data ?? null, {
    ramGb: requiredRamGb,
    cpus: requiredCpus,
    vmCount,
    multiplier,
  })
  const tone = toneFor(evaluation.status)

  return (
    <div className={cn("rounded-md border px-3 py-2.5 text-sm text-foreground", statusSurface(tone))}>
      <div className="flex items-start gap-2">
        <IconFor status={evaluation.status} />
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium">
            {label ? `${label}: ` : ""}
            {evaluation.headline}
          </p>
          <p className="text-xs text-foreground/90">{evaluation.detail}</p>
          {vmCount != null && vmCount > 0 ? (
            <p className="text-xs text-muted-foreground">
              {vmCount} VM{vmCount === 1 ? "" : "s"}
              {multiplier != null && multiplier > 1 ? ` × ${multiplier}` : ""}
              {evaluation.totalCpus != null ? ` · host has ${evaluation.totalCpus} CPU cores` : ""}
              {evaluation.cpuPct != null ? ` at ${evaluation.cpuPct.toFixed(0)}%` : ""}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  )
}
