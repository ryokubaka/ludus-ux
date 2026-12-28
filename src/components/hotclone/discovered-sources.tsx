"use client"

import { Loader2, Plus } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { HotcloneDiscoveredSource } from "@/lib/hotclone/types"
import { cn } from "@/lib/core/utils"
import { statusText } from "@/lib/ui/status-colors"

export function discoveredSubtitle(source: HotcloneDiscoveredSource): string {
  const vms = `${source.vmCount} VM${source.vmCount === 1 ? "" : "s"}, ${source.runningVmCount} running`
  if (source.kind !== "goad" || !source.goadLab) return vms
  const ext = source.goadExtensions.length > 0 ? source.goadExtensions.join(", ") : "no extensions"
  return `${source.goadLab} · ${ext} · ${vms}`
}

/** Source ranges on the Ludus server that this LUX does not list yet. */
export function DiscoveredSources({
  sources,
  readOnly,
  addingRangeIds,
  onAdd,
}: {
  sources: HotcloneDiscoveredSource[]
  /** Impersonating: Add is disabled. */
  readOnly: boolean
  addingRangeIds: ReadonlySet<string>
  onAdd: (source: HotcloneDiscoveredSource) => void
}) {
  if (sources.length === 0) return null
  return (
    <section aria-labelledby="hotclone-discovered" className="space-y-2">
      <div>
        <h3 id="hotclone-discovered" className="text-sm font-medium">
          Found on this Ludus server
        </h3>
        <p className="text-xs text-muted-foreground">
          Another LUX, or an earlier install of this one, built these. Add one to use it here. Until then this LUX does
          not protect its range from changes.
        </p>
      </div>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {sources.map((source) => {
          const adding = addingRangeIds.has(source.rangeId)
          return (
            <li key={source.rangeId} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{source.label}</span>
                  <Badge variant="outline" className="text-[11px]">
                    {source.kind === "goad" ? "GOAD" : "Ludus Range"}
                  </Badge>
                  <span className="font-mono text-xs text-muted-foreground">{source.rangeId}</span>
                </div>
                <p className="text-xs text-muted-foreground">{discoveredSubtitle(source)}</p>
                {source.reason ? <p className={cn("text-xs", statusText("warning"))}>{source.reason}</p> : null}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={readOnly || adding || source.reason !== null}
                aria-label={`Add ${source.label} (${source.rangeId})`}
                onClick={() => onAdd(source)}
              >
                {adding ? <Loader2 className="animate-spin" aria-hidden /> : <Plus aria-hidden />}
                {adding ? "Checking…" : "Add"}
              </Button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
