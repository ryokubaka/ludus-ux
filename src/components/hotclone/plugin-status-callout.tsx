"use client"

import Link from "next/link"
import { AlertTriangle } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { cn } from "@/lib/core/utils"
import { statusSurface } from "@/lib/ui/status-colors"
import type { HotclonePluginStatus } from "@/lib/hotclone/types"

interface PluginStatusCalloutProps {
  status: HotclonePluginStatus | null | undefined
  /** Render a fallback warning even while detailed status is still loading or unavailable. */
  showWhenUnknown?: boolean
  /** Show the link to Settings → Host Tools. */
  isAdmin?: boolean
  className?: string
}

/** Why Hot Clone is unavailable. Renders nothing when the plugin is ready. */
export function PluginStatusCallout({
  status,
  showWhenUnknown = false,
  isAdmin = true,
  className,
}: PluginStatusCalloutProps) {
  if (status?.ready) return null
  if (!status && !showWhenUnknown) return null
  const problem = status?.problem ?? "pve-hotclone is not installed or not ready on the Proxmox/Ludus host."
  return (
    <Alert className={cn(statusSurface("warning"), "text-foreground [&>svg]:text-status-warning", className)}>
      <AlertTriangle className="h-4 w-4" />
      <AlertDescription className="space-y-1">
        <p>{problem}</p>
        {isAdmin ? (
          <p>
            <Link href="/settings?tab=host-tools" className="text-primary underline-offset-4 hover:underline">
              Open Settings → Host Tools to install or manage pve-hotclone
            </Link>
          </p>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}
