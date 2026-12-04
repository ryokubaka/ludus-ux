"use client"

import { useQuery } from "@tanstack/react-query"
import { Zap } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { listReadyCatalog } from "@/lib/hotclone/client"
import type { HotcloneReadyCatalog } from "@/lib/hotclone/types"
import { cn } from "@/lib/core/utils"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"
import { statusBadge } from "@/lib/ui/status-colors"

/** Shared fast query of all ready Hot Clone sources visible to this user. */
export function useHotcloneReadyCatalog(enabled = true) {
  const scopeTag = useEffectiveScopeTag()
  return useQuery<HotcloneReadyCatalog>({
    queryKey: queryKeys.hotcloneReady(scopeTag),
    queryFn: () => listReadyCatalog(),
    enabled,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: 1,
  })
}

/** Compact badge highlighting any blueprint, GOAD lab, or deploy option with a ready Hot Clone source. */
export function HotcloneReadyBadge({
  detail,
  className,
}: {
  detail?: string | null
  className?: string
}) {
  return (
    <Badge
      variant="outline"
      className={cn("inline-flex items-center gap-1 text-[10px] font-medium", statusBadge("success"), className)}
      title={detail ? `Hot Clone Ready: ${detail}` : "Hot Clone Ready — deploys in about a minute"}
    >
      <Zap className="h-3 w-3 shrink-0" aria-hidden />
      <span>Hot Clone Ready</span>
      {detail ? <span className="opacity-80">· {detail}</span> : null}
    </Badge>
  )
}
