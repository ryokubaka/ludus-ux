/**
 * Pure state helpers for tracking a Hot Clone GOAD source build on `/goad/[id]`.
 */
import { HOTCLONE_SOURCE_RANGE_ID } from "@/lib/hotclone/constants"
import type { HotcloneSource } from "@/lib/hotclone/types"

export type GoadHotcloneFollowupPhase =
  | "building"
  | "verifying"
  | "ready"
  | "failed"
  | "stopped"

export const HOTCLONE_READY_REDIRECT_SECONDS = 5

export function isHotcloneSourceRangeId(rangeId: string | null | undefined): boolean {
  return Boolean(rangeId && HOTCLONE_SOURCE_RANGE_ID.test(rangeId.trim()))
}

export function hotcloneSourceStatusHref(sourceId?: string | null): string {
  const id = sourceId?.trim()
  return id ? `/admin/hotclones?source=${encodeURIComponent(id)}` : "/admin/hotclones"
}

export function shouldPollHotcloneSource(source: HotcloneSource | null, opts: {
  isRunning: boolean
  exitCode: number | null
  reconciling: boolean
}): boolean {
  if (opts.reconciling) return false
  if (!source) return !opts.isRunning && opts.exitCode === 0
  if (source.status === "verifying") return true
  if (source.status === "deploying" && !opts.isRunning && opts.exitCode !== null) return true
  return false
}

export function deriveGoadHotclonePhase(opts: {
  source: HotcloneSource | null
  isRunning: boolean
  exitCode: number | null
  reconciling: boolean
}): GoadHotcloneFollowupPhase | null {
  const { source, isRunning, exitCode, reconciling } = opts
  if (isRunning) return "building"
  if (reconciling) return "verifying"
  if (source) {
    switch (source.status) {
      case "ready":
        return "ready"
      case "stopped":
        return "stopped"
      case "error":
      case "degraded":
        return "failed"
      case "verifying":
        return "verifying"
      case "deploying":
        if (exitCode === 0) return "verifying"
        if (exitCode !== null && exitCode !== 0) return "failed"
        return "building"
      case "deleting":
        return null
      default: {
        const _exhaustive: never = source.status
        return _exhaustive
      }
    }
  }
  if (exitCode === 0) return "verifying"
  if (exitCode !== null && exitCode !== 0) return "failed"
  return null
}

export function shouldAutoRedirectHotcloneSource(opts: {
  phase: GoadHotcloneFollowupPhase | null
  observedDeployFinish: boolean
  exitCode: number | null
  stayOnLogs: boolean
}): boolean {
  return (
    opts.phase === "ready" &&
    opts.observedDeployFinish &&
    opts.exitCode === 0 &&
    !opts.stayOnLogs
  )
}
