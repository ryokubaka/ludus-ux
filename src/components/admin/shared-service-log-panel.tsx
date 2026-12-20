"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Loader2, Square, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { LogViewerCompound } from "@/components/range/log-viewer"
import { cn, getRangeStateBadge } from "@/lib/core/utils"
import {
  buildDeployLogStreamUrl,
  isDeployLogRotateFrame,
  parseDeployLogStreamCursor,
  type DeployLogStreamCursor,
} from "@/lib/logs/deploy-log-stream-cursor"
import { statusSurface } from "@/lib/ui/status-colors"

export interface ActiveSharedServiceDeploy {
  service: "nexus" | "share" | "shared"
  rangeId: string
  createdRange?: boolean
  /** Incrementing token so re-running on the same rangeId starts a fresh stream. */
  runId: number
}

interface SharedServiceLogPanelProps {
  deploy: ActiveSharedServiceDeploy
  onComplete: (finalState: string) => void
  onAbort: (rangeId: string) => Promise<void>
  onDismiss: () => void
}

const MAX_LINES = 5000

export function SharedServiceLogPanel({
  deploy,
  onComplete,
  onAbort,
  onDismiss,
}: SharedServiceLogPanelProps) {
  const [lines, setLines] = useState<string[]>([])
  const [streaming, setStreaming] = useState(true)
  const [rangeState, setRangeState] = useState<string>("DEPLOYING")
  const [streamError, setStreamError] = useState<string | null>(null)
  const [aborting, setAborting] = useState(false)

  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    let cursor: DeployLogStreamCursor | null = null
    let sawDeploying = false
    let completed = false

    setLines([])
    setStreaming(true)
    setRangeState("DEPLOYING")
    setStreamError(null)

    const appendLine = (line: string) => {
      if (!active) return
      setLines((prev) => {
        const next = prev.length >= MAX_LINES ? prev.slice(prev.length - MAX_LINES + 1) : prev
        return [...next, line]
      })
    }

    const run = async () => {
      let reconnects = 0
      while (active && !controller.signal.aborted && !completed) {
        const url = buildDeployLogStreamUrl(window.location.origin, {
          rangeId: deploy.rangeId,
          snapshotStart: false,
          cursor,
          wasDeploying: sawDeploying,
          adminScope: true,
        })

        let rotated = false
        try {
          const res = await fetch(url, {
            signal: controller.signal,
            credentials: "same-origin",
            headers: { Accept: "text/event-stream" },
          })
          if (!res.ok || !res.body) {
            throw new Error(`Log stream returned HTTP ${res.status}`)
          }

          reconnects = 0
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ""

          while (active && !controller.signal.aborted) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const parts = buffer.split("\n\n")
            buffer = parts.pop() ?? ""

            for (const block of parts) {
              const blockLines = block.split("\n")
              const dataParts: string[] = []
              for (const raw of blockLines) {
                if (isDeployLogRotateFrame(raw)) {
                  rotated = true
                } else if (raw.startsWith("id: ")) {
                  const parsed = parseDeployLogStreamCursor(raw.slice(4))
                  if (parsed) cursor = parsed
                } else if (raw.startsWith("data: ")) {
                  dataParts.push(raw.slice(6))
                }
              }
              if (dataParts.length === 0) continue
              const payload = dataParts.join("\n")

              if (payload.startsWith("[STATE] ")) {
                const st = payload.slice(8).trim()
                if (st === "DEPLOYING" || st === "WAITING") sawDeploying = true
                if (active && st) setRangeState(st)
              } else if (payload.startsWith("[DONE] ")) {
                const finalState = payload.slice(7).trim() || "SUCCESS"
                completed = true
                if (active) {
                  setRangeState(finalState)
                  setStreaming(false)
                  onCompleteRef.current(finalState)
                }
                break
              } else if (payload.startsWith("[ERROR] ")) {
                const msg = payload.slice(8).trim() || "Log stream error"
                completed = true
                if (active) {
                  setStreamError(msg)
                  setStreaming(false)
                }
                break
              } else {
                appendLine(payload)
              }
            }
            if (completed) break
          }
        } catch (err) {
          if (controller.signal.aborted || !active) break
          reconnects++
          if (reconnects > 5) {
            setStreamError(err instanceof Error ? err.message : "Log stream disconnected")
            setStreaming(false)
            break
          }
          await new Promise((r) => setTimeout(r, Math.min(2000 * reconnects, 10_000)))
          continue
        }

        if (completed || controller.signal.aborted || !active) break
        if (!rotated) {
          reconnects++
          if (reconnects > 5) {
            setStreaming(false)
            break
          }
          await new Promise((r) => setTimeout(r, 1500))
        }
      }
    }

    void run()

    return () => {
      active = false
      controller.abort()
    }
  }, [deploy.rangeId, deploy.runId])

  const handleAbortClick = useCallback(async () => {
    setAborting(true)
    try {
      await onAbort(deploy.rangeId)
    } finally {
      setAborting(false)
    }
  }, [deploy.rangeId, onAbort])

  const label = (() => {
    switch (deploy.service) {
      case "nexus":
        return "Nexus Cache"
      case "share":
        return "Ludus File Share"
      case "shared":
        return "Shared Service"
      default: {
        const _exhaustive: never = deploy.service
        return _exhaustive
      }
    }
  })()
  const badgeClass = getRangeStateBadge(rangeState)

  return (
    <div className="mt-4 rounded-lg border border-border bg-muted/10 p-3 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-xs font-semibold">{label} deployment</span>
          <span className="font-mono text-[11px] text-muted-foreground">
            range: {deploy.rangeId}
            {deploy.createdRange ? " (auto-created)" : ""}
          </span>
          <Badge variant="outline" className={cn("text-[10px]", badgeClass)}>
            {streaming ? <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin" aria-hidden /> : null}
            {rangeState}
          </Badge>
        </div>

        <div className="flex items-center gap-1.5">
          {streaming ? (
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs px-2 text-status-error hover:text-status-error"
              disabled={aborting}
              onClick={handleAbortClick}
            >
              {aborting ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Square className="h-3 w-3" />
              )}
              Abort
            </Button>
          ) : null}
          <Button
            size="icon-sm"
            variant="ghost"
            className="h-7 w-7 text-muted-foreground"
            title="Dismiss log panel"
            onClick={onDismiss}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {streamError ? (
        <p className={cn("rounded-md border px-2.5 py-1.5 text-xs", statusSurface("error"))}>
          {streamError}
        </p>
      ) : null}

      <LogViewerCompound.Root
        lines={lines}
        live={streaming}
        liveLabel={`${label} deploy`}
        maxHeight="300px"
        downloadFilename={`ludus-${deploy.service}-${deploy.rangeId}`}
        onClear={() => setLines([])}
      >
        <LogViewerCompound.Toolbar />
        <LogViewerCompound.Search />
        <LogViewerCompound.Body />
      </LogViewerCompound.Root>
    </div>
  )
}
