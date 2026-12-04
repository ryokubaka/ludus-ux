"use client"

import { useEffect } from "react"
import { useQuery } from "@tanstack/react-query"
import { Flame } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { availabilityRef, getAvailability } from "@/lib/hotclone/client"
import type { HotcloneAvailability, HotcloneAvailabilityQuery } from "@/lib/hotclone/types"
import { cn, timeAgo } from "@/lib/core/utils"
import { queryKeys } from "@/lib/ui/query-keys"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"

function queryEnabled(query: HotcloneAvailabilityQuery | null): query is HotcloneAvailabilityQuery {
  if (!query) return false
  return query.kind === "blueprint" ? query.blueprintId.trim().length > 0 : query.lab.trim().length > 0
}

/**
 * Availability for one deploy screen. The option and the screen that owns it call this with the
 * same query, so they share one cache entry and one request.
 */
export function useHotcloneAvailability(query: HotcloneAvailabilityQuery | null): HotcloneAvailability | null {
  const scopeTag = useEffectiveScopeTag()
  const enabled = queryEnabled(query)
  const { data } = useQuery({
    queryKey: enabled
      ? queryKeys.hotcloneAvailable(scopeTag, query.kind, availabilityRef(query))
      : queryKeys.hotcloneAvailable(scopeTag, "none", ""),
    queryFn: () => getAvailability(query as HotcloneAvailabilityQuery),
    enabled,
    staleTime: 30_000,
    retry: false,
  })
  return enabled ? (data ?? null) : null
}

function formatGb(ramMb: number): string {
  const gb = ramMb / 1024
  return Number.isInteger(gb) ? String(gb) : gb.toFixed(1)
}

function formatExtensionSet(set: string[]): string {
  return set.length > 0 ? set.join(", ") : "no extensions"
}

export interface HotcloneDeployOptionProps {
  /** Null while the screen has nothing to look up (no blueprint or lab picked yet). */
  query: HotcloneAvailabilityQuery | null
  selected: boolean
  onSelectedChange: (selected: boolean) => void
  className?: string
}

/** "Deploy from Hot Clone" choice on a deploy screen (spec §6.3). */
export function HotcloneDeployOption({ query, selected, onSelectedChange, className }: HotcloneDeployOptionProps) {
  const availability = useHotcloneAvailability(query)
  const source = availability?.source ?? null

  // A source that goes away (unpublished, deleted, query changed) cannot stay selected.
  useEffect(() => {
    if (selected && !source) onSelectedChange(false)
  }, [selected, source, onSelectedChange])

  if (!availability) return null

  if (source) {
    const built = source.readyAt ? ` Built ${timeAgo(source.readyAt)}.` : ""
    return (
      <label
        className={cn(
          "flex cursor-pointer items-start gap-3 rounded-md border p-3 transition-colors",
          selected ? "border-primary bg-accent" : "border-border hover:bg-accent/50",
          className,
        )}
      >
        <Checkbox
          className="mt-0.5"
          checked={selected}
          onCheckedChange={(value) => onSelectedChange(value === true)}
          aria-label="Deploy from Hot Clone"
        />
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
            <Flame className="h-4 w-4 text-primary" aria-hidden />
            Deploy from Hot Clone
            {source.stale && <Badge variant="warning">Blueprint changed since this was built</Badge>}
          </span>
          <span className="block text-xs text-muted-foreground">
            Clones {source.vmCount} running VMs in about a minute. Uses {formatGb(source.ramMb)} GB of host
            memory.{built}
          </span>
          {selected && (
            <span className="block text-xs text-foreground">
              The clone uses the configuration the Hot Clone was built with. Edits on this screen are not applied.
            </span>
          )}
        </span>
      </label>
    )
  }

  const otherSets = query?.kind === "goad" ? availability.otherExtensionSets : []
  if (!availability.reason && otherSets.length === 0) return null

  return (
    <div className={cn("space-y-1", className)}>
      {availability.reason && <p className="text-xs text-muted-foreground">{availability.reason}</p>}
      {otherSets.length > 0 && (
        <p className="text-xs text-muted-foreground">
          A Hot Clone exists for this lab with {otherSets.map(formatExtensionSet).join(" or ")}. Match that selection
          to use it. Extensions can be installed after the deploy.
        </p>
      )}
    </div>
  )
}
