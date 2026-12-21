"use client"

import dynamic from "next/dynamic"
import { AlertTriangle, Check, CheckCircle2, ExternalLink, Loader2, Server, Shield } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { TabsContent } from "@/components/ui/tabs"
import { cn } from "@/lib/core/utils"
import { statusSurface } from "@/lib/ui/status-colors"
import type { GoadDeployTabProps } from "./types"

const GoadTerminal = dynamic(
  () => import("@/components/goad/goad-terminal").then((m) => ({ default: m.GoadTerminal })),
  { ssr: false },
)

const GoadLogSplitPane = dynamic(
  () => import("@/components/goad/goad-log-split-pane").then((m) => ({ default: m.GoadLogSplitPane })),
  { ssr: false },
)

export function GoadDeployTab({
  instance,
  instanceId,
  isRunning,
  isRangeStreaming,
  rangeState,
  currentAction,
  exitCode,
  lines,
  rangeLogLines,
  clear,
  clearRangeLogs,
  handleRefreshRangeLogs,
  rangeLogRefreshBusy,
  rangeElapsed,
  goadElapsed,
  postProcessingStep,
  deletingRange,
  hotcloneSourceBanner,
}: GoadDeployTabProps) {
  const goadFinished = exitCode !== null && !isRunning
  return (
    <TabsContent value="deploy" className="mt-4 flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center gap-3 mb-3 flex-shrink-0 flex-wrap">
        {deletingRange ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin text-status-error" />
            <span className="text-sm text-status-error">
              {goadFinished ? "Removing the GOAD workspace…" : "Deleting range…"}
            </span>
          </>
        ) : isRunning && currentAction ? (
          <>
            <div className="h-2 w-2 rounded-full bg-status-success animate-pulse" />
            <span className="text-sm text-status-success">Running: {currentAction}</span>
          </>
        ) : null}
        {instance.ludusRangeId && rangeState && !deletingRange && (
          <Badge
            variant={
              rangeState === "SUCCESS"
                ? "success"
                : rangeState === "ERROR" || rangeState === "ABORTED"
                  ? "destructive"
                  : "warning"
            }
          >
            <Server className="h-3 w-3 mr-1" />
            Range: {rangeState}
          </Badge>
        )}
        {!instance.ludusRangeId && (
          <span className="text-xs text-status-warning">
            No dedicated range — click Provide to create one before provisioning.
          </span>
        )}
        {exitCode !== null && !deletingRange && (
          <Badge variant={exitCode === 0 ? "success" : "destructive"}>
            GOAD {exitCode === 0 ? "Completed ✓" : `Failed (exit ${exitCode})`}
          </Badge>
        )}
        {lines.length === 0 && rangeLogLines.length === 0 && !isRunning && (
          <span className="text-xs text-muted-foreground">
            Use an action button above to start — output will appear here.
          </span>
        )}
      </div>

      {postProcessingStep !== "idle" && (
        <div className="mb-3 flex-shrink-0 flex items-center gap-2 rounded-lg border border-status-info/25 bg-status-info/5 px-3 py-2 text-xs">
          <Shield className="h-3.5 w-3.5 text-status-info shrink-0" />
          <div className="flex items-center gap-1.5 flex-wrap">
            <span
              className={cn(
                "flex items-center gap-1 px-2 py-0.5 rounded border text-[11px]",
                postProcessingStep === "network-deploying"
                  ? "border-status-success/30 bg-status-success/10 text-status-success"
                  : "border-status-warning/30 bg-status-warning/10 text-status-warning",
              )}
            >
              {postProcessingStep === "network-deploying" ? (
                <Check className="h-2.5 w-2.5" />
              ) : (
                <Loader2 className="h-2.5 w-2.5 animate-spin" />
              )}
              Step 1 — GOAD {postProcessingStep === "network-deploying" ? "done" : "running"}
            </span>
            <span className="text-muted-foreground/60">→</span>
            <span
              className={cn(
                "flex items-center gap-1 px-2 py-0.5 rounded border text-[11px]",
                postProcessingStep === "network-deploying"
                  ? "border-status-info/40 bg-status-info/10 text-status-info animate-pulse"
                  : "border-border/60 bg-muted/30 text-muted-foreground",
              )}
            >
              {postProcessingStep === "network-deploying" ? (
                <Loader2 className="h-2.5 w-2.5 animate-spin" />
              ) : (
                <Shield className="h-2.5 w-2.5" />
              )}
              Step 2 — Firewall redeploy{" "}
              {postProcessingStep === "network-deploying" ? "running" : "pending"}
            </span>
          </div>
        </div>
      )}

      {!deletingRange && hotcloneSourceBanner && (
        <div
          role="status"
          className={cn(
            "mb-3 flex-shrink-0 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-xs",
            statusSurface(
              hotcloneSourceBanner.phase === "ready"
                ? "success"
                : hotcloneSourceBanner.phase === "failed"
                  ? "error"
                  : hotcloneSourceBanner.phase === "stopped"
                    ? "warning"
                    : "info",
            ),
          )}
        >
          <div className="flex min-w-0 items-start gap-2">
            {hotcloneSourceBanner.phase === "building" || hotcloneSourceBanner.phase === "verifying" ? (
              <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : hotcloneSourceBanner.phase === "ready" ? (
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            )}
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium text-foreground">
                {hotcloneSourceBanner.phase === "building"
                  ? `Building Hot Clone source${hotcloneSourceBanner.label ? `: ${hotcloneSourceBanner.label}` : ""} (${hotcloneSourceBanner.rangeId})`
                  : hotcloneSourceBanner.phase === "verifying"
                    ? `Verifying Hot Clone source readiness (${hotcloneSourceBanner.rangeId})…`
                    : hotcloneSourceBanner.phase === "ready"
                      ? `Hot Clone source ready${hotcloneSourceBanner.label ? `: ${hotcloneSourceBanner.label}` : ""} (${hotcloneSourceBanner.rangeId})`
                      : hotcloneSourceBanner.phase === "stopped"
                        ? `Hot Clone source stopped (${hotcloneSourceBanner.rangeId})`
                        : `Hot Clone source needs attention (${hotcloneSourceBanner.rangeId})`}
              </div>
              <div className="text-muted-foreground break-words">
                {hotcloneSourceBanner.phase === "building"
                  ? "When GOAD finishes, LUX automatically checks compatibility (converting raw EFI disks to qcow2 if needed) and updates Hot Clone status."
                  : hotcloneSourceBanner.phase === "verifying"
                    ? "Checking VM disks and compatibility on the Proxmox host (converting raw EFI disks to qcow2 if needed)."
                    : hotcloneSourceBanner.phase === "ready"
                      ? hotcloneSourceBanner.redirectCountdown !== null
                        ? `All VM disks and compatibility checks passed. Opening Hot Clones in ${hotcloneSourceBanner.redirectCountdown}s…`
                        : "All VM disks and compatibility checks passed. Ready to clone."
                      : hotcloneSourceBanner.statusDetail ??
                        "Open Hot Clone status to inspect compatibility details or recheck the source."}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {hotcloneSourceBanner.redirectCountdown !== null && (
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={hotcloneSourceBanner.onStayOnLogs}>
                Stay on logs
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={hotcloneSourceBanner.onOpenStatus}>
              <ExternalLink className="h-3 w-3" />
              {hotcloneSourceBanner.redirectCountdown !== null
                ? `Open Hot Clones (${hotcloneSourceBanner.redirectCountdown}s)`
                : "Open Hot Clone Status"}
            </Button>
          </div>
        </div>
      )}

      {deletingRange && (
        <Alert variant="destructive" className="mb-3 flex-shrink-0">
          <Loader2 className="h-4 w-4 animate-spin" />
          <AlertDescription className="text-xs">
            <strong>Deleting {instance.ludusRangeId ?? "the Ludus range"}.</strong>{" "}
            {goadFinished
              ? "GOAD finished ludus range rm. The workspace is being removed."
              : "GOAD is running ludus range rm. Ludus deploy logs stay hidden — they are the previous deploy, not this delete."}
          </AlertDescription>
        </Alert>
      )}

      {!deletingRange &&
        !isRangeStreaming &&
        !isRunning &&
        (rangeState === "DEPLOYING" || rangeState === "WAITING") &&
        instance.ludusRangeId && (
          <Alert variant="destructive" className="mb-3 flex-shrink-0">
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription className="text-xs">
              <strong>Range stuck in DEPLOYING.</strong> The Ludus deployment process appears to have
              finished without updating its state — a known Ludus issue after certain Ansible failures.
              Use the red <strong>Abort</strong> button in the top action bar (next to Status) to reset
              the range state so you can re-run Provide.
            </AlertDescription>
          </Alert>
        )}

      {deletingRange ? (
        <GoadTerminal
          lines={lines}
          onClear={clear}
          resizable={false}
          label={`Range deletion — ${instanceId}${isRunning ? ` · ludus range rm${goadElapsed ? ` · ${goadElapsed}` : ""}` : exitCode !== null ? ` · exit ${exitCode}` : ""}`}
          className="flex h-full min-h-0 flex-1 flex-col"
        />
      ) : (
      <GoadLogSplitPane
        className="min-h-0 flex-1 gap-3"
        left={
          <GoadTerminal
            lines={rangeLogLines}
            onClear={clearRangeLogs}
            onRefresh={instance.ludusRangeId ? handleRefreshRangeLogs : undefined}
            refreshLoading={rangeLogRefreshBusy}
            resizable={false}
            label={`Range Logs — ${instance.ludusRangeId ?? "no range"}${isRangeStreaming ? ` (live)${rangeElapsed ? ` · ${rangeElapsed}` : ""}` : rangeState ? ` · ${rangeState}` : ""}`}
            className="flex h-full min-h-0 flex-1 flex-col"
          />
        }
        right={
          <GoadTerminal
            lines={lines}
            onClear={clear}
            resizable={false}
            label={`GOAD Logs — ${instanceId}${isRunning ? ` — ${currentAction ?? "running"}${goadElapsed ? ` · ${goadElapsed}` : ""}` : exitCode !== null ? ` · exit ${exitCode}` : ""}`}
            className="flex h-full min-h-0 flex-1 flex-col"
          />
        }
      />
      )}
    </TabsContent>
  )
}
