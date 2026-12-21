/**
 * Hot Clone status → color kind and label (spec §6). One table for every screen
 * that shows a source or a job, so the admin page, the deploy dialog, and the
 * Settings card never disagree on what a status means.
 */
import type { StatusKind } from "@/lib/ui/status-colors"
import type { HotcloneJobKind, HotcloneJobStatus, HotcloneSourceStatus } from "@/lib/hotclone/types"
import { HOTCLONE_ACTIVE_JOB_STATUSES } from "@/lib/hotclone/types"

export interface HotcloneStatusView {
  kind: StatusKind
  label: string
}

const SOURCE_STATUS: Record<HotcloneSourceStatus, HotcloneStatusView> = {
  ready: { kind: "success", label: "Ready" },
  deploying: { kind: "info", label: "Deploying" },
  verifying: { kind: "info", label: "Checking" },
  stopped: { kind: "neutral", label: "Stopped" },
  degraded: { kind: "warning", label: "Needs attention" },
  error: { kind: "error", label: "Failed" },
  deleting: { kind: "neutral", label: "Deleting" },
}

const JOB_STATUS: Record<HotcloneJobStatus, HotcloneStatusView> = {
  queued: { kind: "info", label: "Queued" },
  running: { kind: "info", label: "Running" },
  succeeded: { kind: "success", label: "Done" },
  rolling_back: { kind: "warning", label: "Rolling back" },
  rolled_back: { kind: "error", label: "Failed, rolled back" },
  failed: { kind: "error", label: "Failed" },
  rollback_failed: { kind: "error", label: "Failed, cleanup incomplete" },
  cancelled: { kind: "aborted", label: "Cancelled" },
}

const UNKNOWN: HotcloneStatusView = { kind: "neutral", label: "Unknown" }

export function sourceStatusView(status: HotcloneSourceStatus | string): HotcloneStatusView {
  return SOURCE_STATUS[status as HotcloneSourceStatus] ?? { ...UNKNOWN, label: status || UNKNOWN.label }
}

export function jobStatusView(status: HotcloneJobStatus | string): HotcloneStatusView {
  return JOB_STATUS[status as HotcloneJobStatus] ?? { ...UNKNOWN, label: status || UNKNOWN.label }
}

/** A job that may still write log lines or change status. */
export function isActiveJobStatus(status: HotcloneJobStatus | string | null | undefined): boolean {
  return !!status && (HOTCLONE_ACTIVE_JOB_STATUSES as readonly string[]).includes(status)
}

/** A source the list should poll quickly for (spec §6.4). */
export function isBusySourceStatus(status: HotcloneSourceStatus | string): boolean {
  return status === "deploying" || status === "verifying" || status === "deleting"
}

const STEP_LABELS: Record<string, string> = {
  // deploy
  create_range: "Create range",
  set_config: "Write range config",
  probe_target: "Check target network",
  acquire_source: "Wait for the source",
  clone: "Clone VMs",
  reboot_linux: "Reboot Linux VMs",
  readdress_guests: "Re-address guests",
  ludus_network: "Ludus network deploy",
  windows_cleanup: "Clean up Windows network",
  goad_workspace: "Copy GOAD workspace",
  verify: "Verify range",
  // source_create
  ludus_deploy: "Start Ludus deploy",
  wait_deploy: "Wait for Ludus deploy",
  readiness: "Check readiness",
  // source_delete
  check_dependents: "Check dependent clones",
  remove_goad_workspace: "Remove GOAD workspace",
  delete_range: "Delete range",
  collect_layers: "Free disk layers",
  forget: "Remove source record",
}

/** Human label for a job step name. Unknown names are shown with spaces for underscores. */
export function stepLabel(step: string): string {
  const known = STEP_LABELS[step]
  if (known) return known
  const spaced = step.replace(/_/g, " ").trim()
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : "Step"
}

const JOB_KIND_LABELS: Record<HotcloneJobKind, string> = {
  source_create: "Create source",
  source_convert: "Convert existing range",
  source_delete: "Delete source",
  deploy: "Deploy",
}

export function jobKindLabel(kind: HotcloneJobKind | string): string {
  return JOB_KIND_LABELS[kind as HotcloneJobKind] ?? stepLabel(kind)
}

/** `ramMb` as GB with one decimal place, without a trailing `.0`. */
export function formatRamGb(ramMb: number): string {
  const gb = Math.round((ramMb / 1024) * 10) / 10
  return Number.isInteger(gb) ? String(gb) : gb.toFixed(1)
}
