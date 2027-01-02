import "server-only"
import { logError } from "@/lib/logs/log-safe"

import { randomUUID } from "crypto"
import { getDb } from "@/lib/core/db"
import type { ExerciseJob, ExerciseJobKind, ExerciseJobStatus, ExerciseJobStep } from "@/lib/exercise/platform/types"
import { decryptGoadTaskSecret, encryptGoadTaskSecret } from "@/lib/goad/goad-task-secret-at-rest"

/**
 * Background jobs for exercise work, built like the Hot Clone runner: steps are stored, a restart
 * resumes at the first unfinished step, and the stored API key is dropped when the job ends.
 * They have their own table because an active Hot Clone job blocks Hot Clone maintenance.
 */

interface Row {
  id: string
  exercise_id: string
  kind: ExerciseJobKind
  title: string
  status: ExerciseJobStatus
  payload_json: string
  steps_json: string
  result_json: string | null
  error: string | null
  api_key_enc: string | null
  cancel_requested: number
  created_by: string
  created_at: number
  started_at: number | null
  ended_at: number | null
}

export type StepOutcome = void | string | { detail: string; warning?: boolean; skipped?: boolean }

export interface JobContext<P = Record<string, unknown>> {
  job: ExerciseJob
  payload: P
  /** The admin key the job was started with. Empty when a service key is configured. */
  apiKey: string
  cancelled(): boolean
  /** Runs one step unless an earlier run finished it. `resumed` means a restart interrupted it. */
  step(key: string, fn: (info: { resumed: boolean; startedAt: number; progress: (detail: string) => void }) => Promise<StepOutcome>): Promise<boolean>
  /** Like `step`, but a failure is recorded and the job goes on. */
  tryStep(key: string, fn: (info: { resumed: boolean; startedAt: number; progress: (detail: string) => void }) => Promise<StepOutcome>): Promise<boolean>
  setResult(result: Record<string, unknown>): void
}

type StepFn = Parameters<JobContext["step"]>[1]
export type JobHandler = (ctx: JobContext<never>) => Promise<void>

export class JobCancelled extends Error {
  constructor() {
    super("Cancelled.")
  }
}

interface Runner {
  handlers: Map<ExerciseJobKind, JobHandler>
  running: Map<string, Promise<void>>
}
const g = globalThis as typeof globalThis & { __luxExerciseJobs?: Runner }
function runner(): Runner {
  g.__luxExerciseJobs ??= { handlers: new Map(), running: new Map() }
  return g.__luxExerciseJobs
}

export function registerExerciseJob<P>(kind: ExerciseJobKind, handler: (ctx: JobContext<P>) => Promise<void>): void {
  runner().handlers.set(kind, handler as unknown as JobHandler)
}

function toJob(r: Row): ExerciseJob {
  return {
    id: r.id,
    exerciseId: r.exercise_id,
    kind: r.kind,
    title: r.title,
    status: r.status,
    steps: JSON.parse(r.steps_json) as ExerciseJobStep[],
    result: r.result_json ? (JSON.parse(r.result_json) as Record<string, unknown>) : null,
    error: r.error,
    cancelRequested: !!r.cancel_requested,
    createdBy: r.created_by,
    createdAt: r.created_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  }
}

function read(id: string): Row | undefined {
  return getDb().prepare("SELECT * FROM exercise_jobs WHERE id = ?").get(id) as Row | undefined
}

export function getExerciseJob(id: string): ExerciseJob | null {
  const r = read(id)
  return r ? toJob(r) : null
}

export function listExerciseJobs(exerciseId: string, limit = 10): ExerciseJob[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_jobs WHERE exercise_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(exerciseId, limit) as Row[]
  return rows.map(toJob)
}

export function activeExerciseJobs(exerciseId: string): ExerciseJob[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_jobs WHERE exercise_id = ? AND status IN ('queued','running') ORDER BY created_at")
    .all(exerciseId) as Row[]
  return rows.map(toJob)
}

function saveSteps(id: string, steps: ExerciseJobStep[]): void {
  getDb().prepare("UPDATE exercise_jobs SET steps_json = ? WHERE id = ?").run(JSON.stringify(steps), id)
}

function finish(id: string, status: ExerciseJobStatus, error: string | null): void {
  getDb()
    .prepare("UPDATE exercise_jobs SET status = ?, error = ?, api_key_enc = NULL, ended_at = ? WHERE id = ?")
    .run(status, error?.slice(0, 1000) ?? null, Date.now(), id)
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 600)

async function run(id: string, handler: JobHandler): Promise<void> {
  const r = read(id)
  if (!r || (r.status !== "queued" && r.status !== "running")) return
  getDb().prepare("UPDATE exercise_jobs SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?").run(Date.now(), id)
  const job = toJob(read(id)!)
  const steps = job.steps
  const cancelled = () => {
    const now = read(id)
    return !now || !!now.cancel_requested
  }

  const exec = async (key: string, fn: StepFn, tolerate: boolean): Promise<boolean> => {
    const step = steps.find((s) => s.key === key)
    if (!step) throw new Error(`Unknown job step ${key}.`)
    if (step.status === "done" || step.status === "skipped") return true
    if (step.status === "failed" && tolerate) return false
    if (cancelled()) throw new JobCancelled()
    const resumed = step.status === "running"
    step.status = "running"
    step.startedAt = resumed && step.startedAt ? step.startedAt : Date.now()
    delete step.detail
    delete step.warning
    saveSteps(id, steps)
    try {
      const out = await fn({
        resumed,
        startedAt: step.startedAt,
        progress: (detail) => {
          if (step.detail === detail) return
          step.detail = detail
          saveSteps(id, steps)
        },
      })
      const o = typeof out === "string" ? { detail: out } : (out ?? { detail: "" })
      step.status = o.skipped ? "skipped" : "done"
      if (o.detail) step.detail = o.detail
      else delete step.detail
      if (o.warning) step.warning = true
      saveSteps(id, steps)
      return true
    } catch (err) {
      if (err instanceof JobCancelled) {
        step.status = "pending"
        delete step.detail
        saveSteps(id, steps)
        throw err
      }
      step.status = "failed"
      step.detail = message(err)
      saveSteps(id, steps)
      if (tolerate) return false
      throw new Error(`${step.label}: ${step.detail}`)
    }
  }

  try {
    await handler({
      job,
      payload: JSON.parse(r.payload_json) as never,
      apiKey: decryptGoadTaskSecret(r.api_key_enc) ?? "",
      cancelled,
      step: (key, fn) => exec(key, fn, false),
      tryStep: (key, fn) => exec(key, fn, true),
      setResult: (result) => {
        job.result = { ...(job.result ?? {}), ...result }
        getDb().prepare("UPDATE exercise_jobs SET result_json = ? WHERE id = ?").run(JSON.stringify(job.result), id)
      },
    })
    const failed = steps.filter((s) => s.status === "failed")
    if (failed.length > 0) finish(id, "failed", `${failed.length} of ${steps.length} steps failed.`)
    else finish(id, "succeeded", null)
  } catch (err) {
    if (err instanceof JobCancelled) finish(id, "cancelled", null)
    else finish(id, "failed", message(err))
  }
}

function start(id: string, kind: ExerciseJobKind): void {
  const st = runner()
  const handler = st.handlers.get(kind)
  if (!handler || st.running.has(id)) return
  const p = Promise.resolve()
    .then(() => run(id, handler))
    .catch((err) => logError(`[exercise-jobs] ${id}: ${message(err)}`))
    .finally(() => st.running.delete(id))
  st.running.set(id, p)
}

export function enqueueExerciseJob(input: {
  exerciseId: string
  kind: ExerciseJobKind
  title: string
  payload: unknown
  steps: Array<{ key: string; label: string }>
  createdBy: string
  apiKey?: string
}): ExerciseJob {
  const id = `exjob_${randomUUID()}`
  const steps: ExerciseJobStep[] = input.steps.map((s) => ({ ...s, status: "pending" }))
  // The service key is read again on resume, so only a personal fallback key is stored.
  const key = process.env.LUX_EXERCISE_API_KEY?.trim() ? null : encryptGoadTaskSecret(input.apiKey)
  const db = getDb()
  db.prepare("DELETE FROM exercise_jobs WHERE ended_at IS NOT NULL AND ended_at < ?").run(Date.now() - 30 * 24 * 60 * 60_000)
  db.prepare(
    `INSERT INTO exercise_jobs (id, exercise_id, kind, title, payload_json, steps_json, api_key_enc, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.exerciseId, input.kind, input.title, JSON.stringify(input.payload ?? {}), JSON.stringify(steps), key, input.createdBy, Date.now())
  start(id, input.kind)
  return getExerciseJob(id)!
}

export function cancelExerciseJob(id: string): ExerciseJob | null {
  getDb().prepare("UPDATE exercise_jobs SET cancel_requested = 1 WHERE id = ? AND status IN ('queued','running')").run(id)
  return getExerciseJob(id)
}

/** Run the unfinished and failed steps of an ended job again. */
export function retryExerciseJob(id: string, apiKey?: string): ExerciseJob {
  const r = read(id)
  if (!r) throw new Error("Job not found.")
  if (r.status !== "failed" && r.status !== "cancelled") throw new Error("Only a failed or cancelled job can be retried.")
  const steps = (JSON.parse(r.steps_json) as ExerciseJobStep[]).map((s) =>
    s.status === "failed" || s.status === "running" ? { key: s.key, label: s.label, status: "pending" as const } : s,
  )
  const key = process.env.LUX_EXERCISE_API_KEY?.trim() ? null : encryptGoadTaskSecret(apiKey)
  getDb()
    .prepare("UPDATE exercise_jobs SET status = 'queued', steps_json = ?, error = NULL, cancel_requested = 0, ended_at = NULL, api_key_enc = ? WHERE id = ?")
    .run(JSON.stringify(steps), key, id)
  start(id, r.kind)
  return getExerciseJob(id)!
}

export function resumeExerciseJobs(): void {
  const rows = getDb().prepare("SELECT id, kind FROM exercise_jobs WHERE status IN ('queued','running') ORDER BY created_at").all() as Row[]
  for (const r of rows) start(r.id, r.kind)
}

export async function waitForExerciseJobs(): Promise<void> {
  while (runner().running.size > 0) await Promise.all([...runner().running.values()])
}

export function exerciseJobPayload<P>(id: string): P | null {
  const r = read(id)
  return r ? (JSON.parse(r.payload_json) as P) : null
}

export function skipFailedSteps(id: string): void {
  const job = getExerciseJob(id)
  if (!job) return
  saveSteps(id, job.steps.map((s) => (s.status === "failed" ? { ...s, status: "skipped" as const, detail: `Skipped. ${s.detail ?? ""}`.trim() } : s)))
}
