/**
 * Job runner, host clone lock, and restart recovery (spec §3.4, §5.5).
 *
 * State lives on `globalThis` so route bundles and `instrumentation.ts` share one
 * runner, one lock, and one handler table.
 */
import "server-only"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { appendJobLine, emitJobEvent } from "@/lib/hotclone/job-log"
import {
  getJob,
  getJobInternal,
  isCancelRequested,
  isTerminalJobStatus,
  listActiveJobs,
  pruneJobs,
  requestCancel,
  saveJobState,
  updateJob,
} from "@/lib/hotclone/store"
import { logAndSafeError } from "@/lib/ui/safe-client-error"
import type { HotcloneJob, HotcloneJobInternal, HotcloneJobKind, HotcloneJobStatus } from "@/lib/hotclone/types"

export interface HotcloneJobContext {
  job: HotcloneJobInternal
  log(line: string): void
  /** Emits `[STEP]` frames, persists the step, and skips a step already in `completedSteps`. */
  step<S extends string>(name: S, index: number, total: number, fn: () => Promise<void>): Promise<void>
  cancelled(): boolean
  /** Throws `HotcloneError("api_key_unavailable")`. */
  apiKey(): string
  /** Admin key for `/ranges/assign`. Empty when the job did not store one. */
  assignApiKey(): string
}

export type HotcloneJobHandler = (ctx: HotcloneJobContext) => Promise<void>

interface RunnerState {
  handlers: Map<HotcloneJobKind, HotcloneJobHandler>
  /** Re-runs rollback for a job found in `rolling_back` at startup. */
  rollbacks: Map<HotcloneJobKind, HotcloneJobHandler>
  running: Map<string, Promise<void>>
  lockTail: Promise<void>
  lockDepth: number
  resumed: boolean
}

const g = globalThis as typeof globalThis & { __luxHotcloneRunner?: RunnerState }
function runner(): RunnerState {
  if (!g.__luxHotcloneRunner) {
    g.__luxHotcloneRunner = {
      handlers: new Map(),
      rollbacks: new Map(),
      running: new Map(),
      lockTail: Promise.resolve(),
      lockDepth: 0,
      resumed: false,
    }
  }
  return g.__luxHotcloneRunner
}

export function registerJobHandler(kind: HotcloneJobKind, handler: HotcloneJobHandler): void {
  runner().handlers.set(kind, handler)
}

/**
 * Handler for a job that a restart found in `rolling_back` (`rollbackDeploy` for deploys).
 * The job's stored `error` / `errorCode` are the cause.
 */
export function registerRollbackHandler(kind: HotcloneJobKind, handler: HotcloneJobHandler): void {
  runner().rollbacks.set(kind, handler)
}

function emitTerminal(jobId: string, status: HotcloneJobStatus, error?: string | null, errorCode?: HotcloneError["code"] | null): void {
  emitJobEvent(jobId, { type: "status", status, error: error ?? null, errorCode: errorCode ?? null })
  emitJobEvent(jobId, { type: "exit", status })
}

/** Sets a terminal status (which also nulls the stored key) and writes `[STATUS]` and `[EXIT]`. */
export function finishJob(
  jobId: string,
  status: HotcloneJobStatus,
  opts?: { error?: string | null; errorCode?: HotcloneError["code"] | null },
): void {
  updateJob(jobId, {
    status,
    ...(opts?.error !== undefined ? { error: opts.error } : {}),
    ...(opts?.errorCode !== undefined ? { errorCode: opts.errorCode } : {}),
  })
  emitTerminal(jobId, status, opts?.error, opts?.errorCode)
}

function buildContext(job: HotcloneJobInternal): HotcloneJobContext {
  const secrets = [job.apiKey, job.assignApiKey].filter((key): key is string => Boolean(key))
  const ctx: HotcloneJobContext = {
    job,
    log(line: string) {
      appendJobLine(job.id, line, { secrets })
    },
    cancelled() {
      return isCancelRequested(job.id)
    },
    apiKey() {
      if (!job.apiKey) {
        throw new HotcloneError(
          "api_key_unavailable",
          "The Ludus API key for this job is no longer available. LUX may have restarted with a different APP_SECRET.",
        )
      }
      return job.apiKey
    },
    assignApiKey() {
      return job.assignApiKey?.trim() || ""
    },
    async step<S extends string>(name: S, index: number, total: number, fn: () => Promise<void>): Promise<void> {
      const done = (ctx.job.state as { completedSteps?: string[] }).completedSteps ?? []
      if (done.includes(name)) {
        emitJobEvent(job.id, { type: "step", step: name, index, total, state: "done" })
        return
      }
      if (isCancelRequested(job.id)) {
        throw new HotcloneError("cancelled", "The job was cancelled.")
      }
      updateJob(job.id, { step: name, stepIndex: index, stepTotal: total })
      emitJobEvent(job.id, { type: "step", step: name, index, total, state: "running" })
      try {
        await fn()
      } catch (err) {
        emitJobEvent(job.id, { type: "step", step: name, index, total, state: "failed" })
        throw err
      }
      const next = saveJobState<{ completedSteps?: string[] }>(job.id, (state) => ({
        ...state,
        completedSteps: [...(state.completedSteps ?? []).filter((s) => s !== name), name],
      }))
      ctx.job.state = next as HotcloneJobInternal["state"]
      emitJobEvent(job.id, { type: "step", step: name, index, total, state: "done" })
    },
  }
  return ctx
}

function wrapError(err: unknown): HotcloneError {
  if (isHotcloneError(err)) return err
  const message = logAndSafeError("hotclone/job", err, "The job failed on the server.")
  return new HotcloneError("host_op_failed", message)
}

async function runJob(jobId: string, handler: HotcloneJobHandler, mode: "start" | "rollback"): Promise<void> {
  const job = getJobInternal(jobId)
  if (!job || isTerminalJobStatus(job.status)) return
  if (mode === "start" && job.status === "queued") {
    if (job.cancelRequested) {
      finishJob(jobId, "cancelled", { error: "Cancelled before it started.", errorCode: "cancelled" })
      return
    }
    updateJob(jobId, { status: "running", startedAt: job.startedAt ?? Date.now() })
    job.status = "running"
    emitJobEvent(jobId, { type: "status", status: "running" })
  }
  const ctx = buildContext(job)
  try {
    await handler(ctx)
    const after = getJob(jobId)
    if (after && !isTerminalJobStatus(after.status)) {
      finishJob(jobId, after.status === "rolling_back" ? "rolled_back" : "succeeded")
    }
  } catch (err) {
    const cause = wrapError(err)
    const after = getJob(jobId)
    if (after && !isTerminalJobStatus(after.status)) {
      const status: HotcloneJobStatus =
        after.status === "rolling_back" ? "rollback_failed" : cause.code === "cancelled" ? "cancelled" : "failed"
      finishJob(jobId, status, { error: cause.message, errorCode: cause.code })
    }
  }
}

function startJob(job: HotcloneJob | HotcloneJobInternal, mode: "start" | "rollback"): void {
  const st = runner()
  if (st.running.has(job.id)) return
  const handler = mode === "rollback" ? st.rollbacks.get(job.kind) : st.handlers.get(job.kind)
  if (!handler) return
  const promise = runJob(job.id, handler, mode)
    .catch((err) => {
      logAndSafeError("hotclone/job-runner", err)
    })
    .finally(() => {
      st.running.delete(job.id)
    })
  st.running.set(job.id, promise)
}

/** Starts every queued job that has a registered handler. */
export function kickJobs(): void {
  for (const job of listActiveJobs()) {
    if (job.status === "queued") startJob(job, "start")
  }
}

/**
 * Cancels a job (§4.1). A queued job that is not running yet becomes `cancelled`
 * at once. A running job stops at its next step boundary. Returns the job.
 */
export function cancelJob(jobId: string): HotcloneJob | null {
  const job = getJob(jobId)
  if (!job) return null
  if (!requestCancel(jobId)) return getJob(jobId)
  if (job.status === "queued" && !runner().running.has(jobId)) {
    finishJob(jobId, "cancelled", { error: "Cancelled before it started.", errorCode: "cancelled" })
  }
  return getJob(jobId)
}

/**
 * The resume work of `resumeHotcloneJobs`, without the build/Vitest guard:
 * re-kicks queued jobs, re-enters handlers of `running` jobs (each handler skips
 * its `completedSteps`), and re-runs rollback for `rolling_back` jobs.
 */
export function resumeActiveJobs(): void {
  for (const job of listActiveJobs()) {
    if (job.status === "rolling_back") startJob(job, "rollback")
    else startJob(job, "start")
  }
}

function resumeDisabled(): boolean {
  if (process.env.NEXT_PHASE === "phase-production-build") return true
  if (process.env.npm_lifecycle_event === "build") return true
  if (process.env.VITEST) return true
  return false
}

/**
 * Called once from `src/instrumentation.ts`. No-op during `next build` and under Vitest.
 *
 * Registers the source job handlers and the GOAD task subscription, prunes old
 * jobs, and resumes active ones. Register the deploy handler and its rollback
 * (`registerJobHandler("deploy", …)`, `registerRollbackHandler("deploy", …)`)
 * before calling this, or call `resumeActiveJobs()` again after registering.
 */
export function resumeHotcloneJobs(): void {
  if (resumeDisabled()) return
  const st = runner()
  if (st.resumed) return
  st.resumed = true
  void (async () => {
    try {
      const { registerSourceJobHandlers } = await import("@/lib/hotclone/source-service")
      registerSourceJobHandlers()
      pruneJobs()
      resumeActiveJobs()
    } catch (err) {
      logAndSafeError("hotclone/resume", err)
    }
  })()
}

/** Process-wide FIFO. Logs "Waiting for another Hot Clone to finish" once while it waits. */
export function withHostCloneLock<T>(jobId: string, log: (line: string) => void, fn: () => Promise<T>): Promise<T> {
  const st = runner()
  const prev = st.lockTail
  let release!: () => void
  const mine = new Promise<void>((resolve) => {
    release = resolve
  })
  st.lockTail = prev.then(() => mine)
  if (st.lockDepth > 0) log("Waiting for another Hot Clone to finish")
  st.lockDepth++
  return prev
    .then(() => fn())
    .finally(() => {
      st.lockDepth--
      release()
    })
}

/** Test hook: wait for every running job. */
export async function waitForRunningJobs(): Promise<void> {
  while (runner().running.size > 0) {
    await Promise.all([...runner().running.values()])
  }
}

/** Test hook: clear handlers, running jobs, and the lock. */
export function resetJobRunnerForTests(): void {
  g.__luxHotcloneRunner = undefined
}
