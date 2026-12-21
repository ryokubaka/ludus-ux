/**
 * Pure parsing for the Hot Clone job SSE stream (spec §4.3) and the step list
 * `useHotcloneJob` shows. Browser-safe: no server imports.
 *
 * Wire frames (`data: <payload>`):
 * - `[STEP] {"step","index","total","state"}`
 * - `[STATUS] {"status","error","errorCode"}`
 * - `[PING]` keepalive while the job is active
 * - `[EXIT] <final status>` then the server closes the stream
 * - `[ERROR] <message>` when the stream route refuses the request
 * - anything else is a stored, already-stamped log line (`[HH:MM:SS] text`)
 */
import { isBlankDeployLogLine } from "@/lib/logs/log-line-timestamp"
import type { HotcloneErrorCode } from "@/lib/hotclone/errors"
import {
  HOTCLONE_ACTIVE_JOB_STATUSES,
  HOTCLONE_DEPLOY_STEPS,
  HOTCLONE_SOURCE_CONVERT_STEPS,
  HOTCLONE_SOURCE_CREATE_STEPS,
  HOTCLONE_SOURCE_DELETE_STEPS,
  HOTCLONE_TERMINAL_JOB_STATUSES,
  type HotcloneJob,
  type HotcloneJobKind,
  type HotcloneJobStatus,
  type HotcloneStepState,
} from "@/lib/hotclone/types"

export type HotcloneStreamFrame =
  | { type: "step"; step: string; index: number; total: number; state: HotcloneStepState }
  | { type: "status"; status: HotcloneJobStatus; error: string | null; errorCode: HotcloneErrorCode | null }
  | { type: "ping" }
  | { type: "exit"; status: HotcloneJobStatus }
  | { type: "error"; message: string }
  | { type: "blank" }
  | { type: "line"; line: string }

export type HotcloneStepRowState = "pending" | HotcloneStepState

export interface HotcloneStepRow {
  step: string
  index: number
  total: number
  state: HotcloneStepRowState
}

const JOB_STATUSES: readonly string[] = [...HOTCLONE_ACTIVE_JOB_STATUSES, ...HOTCLONE_TERMINAL_JOB_STATUSES]
const STEP_STATES: readonly string[] = ["running", "done", "skipped", "failed"]

export function isHotcloneJobStatus(value: unknown): value is HotcloneJobStatus {
  return typeof value === "string" && JOB_STATUSES.includes(value)
}

export function isTerminalJobStatus(status: HotcloneJobStatus | string | null | undefined): boolean {
  return !!status && (HOTCLONE_TERMINAL_JOB_STATUSES as readonly string[]).includes(status)
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function finiteInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null
}

/** A control prefix followed by end of string or whitespace. `[STEPX]` is a log line. */
function controlBody(data: string, tag: string): string | null {
  if (!data.startsWith(tag)) return null
  const rest = data.slice(tag.length)
  if (rest.length > 0 && !/^\s/.test(rest)) return null
  return rest.trim()
}

/**
 * Parse one SSE `data:` payload. A malformed control frame is returned as a
 * log line so nothing the server sent silently disappears.
 */
export function parseJobStreamFrame(data: string): HotcloneStreamFrame {
  const raw = data.replace(/\r?\n$/, "")
  const trimmed = raw.trim()

  if (trimmed === "[PING]") return { type: "ping" }

  const stepBody = controlBody(trimmed, "[STEP]")
  if (stepBody !== null) {
    const obj = parseJsonObject(stepBody)
    const step = obj && typeof obj.step === "string" ? obj.step.trim() : ""
    const index = obj ? finiteInt(obj.index) : null
    const total = obj ? finiteInt(obj.total) : null
    const state = obj?.state
    if (step && index !== null && total !== null && typeof state === "string" && STEP_STATES.includes(state)) {
      return { type: "step", step, index, total, state: state as HotcloneStepState }
    }
    return { type: "line", line: raw }
  }

  const statusBody = controlBody(trimmed, "[STATUS]")
  if (statusBody !== null) {
    const obj = parseJsonObject(statusBody)
    if (obj && isHotcloneJobStatus(obj.status)) {
      return {
        type: "status",
        status: obj.status,
        error: typeof obj.error === "string" && obj.error ? obj.error : null,
        errorCode: typeof obj.errorCode === "string" && obj.errorCode ? (obj.errorCode as HotcloneErrorCode) : null,
      }
    }
    return { type: "line", line: raw }
  }

  const exitBody = controlBody(trimmed, "[EXIT]")
  if (exitBody !== null) {
    if (isHotcloneJobStatus(exitBody)) return { type: "exit", status: exitBody }
    return { type: "line", line: raw }
  }

  const errorBody = controlBody(trimmed, "[ERROR]")
  if (errorBody !== null) return { type: "error", message: errorBody || "The job log is not available." }

  if (isBlankDeployLogLine(raw)) return { type: "blank" }
  return { type: "line", line: raw }
}

/** The canonical step names for a job kind, in run order. */
export function stepsForJobKind(kind: HotcloneJobKind | string | null | undefined): readonly string[] {
  switch (kind) {
    case "deploy":
      return HOTCLONE_DEPLOY_STEPS
    case "source_create":
      return HOTCLONE_SOURCE_CREATE_STEPS
    case "source_convert":
      return HOTCLONE_SOURCE_CONVERT_STEPS
    case "source_delete":
      return HOTCLONE_SOURCE_DELETE_STEPS
    default:
      return []
  }
}

/** Every canonical step for the job kind, all pending. */
export function initialStepRows(kind: HotcloneJobKind | string | null | undefined): HotcloneStepRow[] {
  const names = stepsForJobKind(kind)
  return names.map((step, index) => ({ step, index, total: names.length, state: "pending" }))
}

function sortRows(rows: HotcloneStepRow[], kind: HotcloneJobKind | string | null | undefined): HotcloneStepRow[] {
  const order = stepsForJobKind(kind)
  const pos = (row: HotcloneStepRow) => {
    const i = order.indexOf(row.step)
    return i >= 0 ? i : order.length + row.index
  }
  return [...rows].sort((a, b) => pos(a) - pos(b))
}

/** Apply one `[STEP]` frame. Unknown step names are added in index order. */
export function applyStepFrame(
  rows: HotcloneStepRow[],
  frame: Extract<HotcloneStreamFrame, { type: "step" }>,
  kind?: HotcloneJobKind | string | null,
): HotcloneStepRow[] {
  const next: HotcloneStepRow = { step: frame.step, index: frame.index, total: frame.total, state: frame.state }
  const at = rows.findIndex((r) => r.step === frame.step)
  if (at >= 0) {
    const copy = [...rows]
    copy[at] = next
    return copy
  }
  return sortRows([...rows, next], kind)
}

/** Overlay `reported` rows onto `base` by step name. Names `base` lacks are added in run order. */
export function mergeStepRows(
  base: HotcloneStepRow[],
  reported: HotcloneStepRow[],
  kind?: HotcloneJobKind | string | null,
): HotcloneStepRow[] {
  if (reported.length === 0) return base
  const byName = new Map(reported.map((r) => [r.step, r]))
  const merged = base.map((r) => byName.get(r.step) ?? r)
  const known = new Set(base.map((r) => r.step))
  const extra = reported.filter((r) => !known.has(r.step))
  return extra.length > 0 ? sortRows([...merged, ...extra], kind) : merged
}

/**
 * Close out the step list once the job ends: after success a step that never
 * ran was skipped, after a failure a step left running failed.
 */
export function finalizeStepRows(rows: HotcloneStepRow[], status: HotcloneJobStatus): HotcloneStepRow[] {
  if (!isTerminalJobStatus(status)) return rows
  if (status === "succeeded") {
    return rows.map((r) => {
      if (r.state === "running") return { ...r, state: "done" }
      if (r.state === "pending") return { ...r, state: "skipped" }
      return r
    })
  }
  return rows.map((r) => (r.state === "running" ? { ...r, state: "failed" } : r))
}

/**
 * Step states from a polled job when the stream is down: steps before
 * `job.step` that are still pending count as done, `job.step` runs.
 */
export function stepRowsFromJob(rows: HotcloneStepRow[], job: HotcloneJob): HotcloneStepRow[] {
  const base = rows.length > 0 ? rows : initialStepRows(job.kind)
  let out = base
  if (job.step) {
    let current = base.findIndex((r) => r.step === job.step)
    if (current < 0) {
      out = sortRows(
        [...base, { step: job.step, index: job.stepIndex, total: job.stepTotal, state: "pending" }],
        job.kind,
      )
      current = out.findIndex((r) => r.step === job.step)
    }
    const active = !isTerminalJobStatus(job.status)
    out = out.map((r, i) => {
      if (r.state !== "pending") return r
      if (i < current) return { ...r, state: "done" }
      if (i === current && active) return { ...r, state: "running" }
      return r
    })
  }
  return isTerminalJobStatus(job.status) ? finalizeStepRows(out, job.status) : out
}

/** Merge a `[STATUS]` or `[EXIT]` frame into the last known job record. */
export function applyStatusToJob(
  job: HotcloneJob | null,
  frame: Extract<HotcloneStreamFrame, { type: "status" | "exit" }>,
): HotcloneJob | null {
  if (!job) return job
  if (frame.type === "exit") return { ...job, status: frame.status }
  return {
    ...job,
    status: frame.status,
    error: frame.error ?? job.error,
    errorCode: frame.errorCode ?? job.errorCode,
  }
}
