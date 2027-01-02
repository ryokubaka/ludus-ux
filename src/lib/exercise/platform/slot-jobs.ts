import "server-only"
import { logError, logWarn } from "@/lib/logs/log-safe"

import { sweepExpiredParticipantSessions } from "@/lib/exercise/platform/accounts"
import { BACKGROUND_SNAPSHOT_TIMEOUT_MS, registerCloseJob } from "@/lib/exercise/platform/closure"
import { assertExerciseOpen } from "@/lib/exercise/platform/closure-state"
import { registerIngressJob } from "@/lib/exercise/platform/ingress"
import {
  activeExerciseJobs,
  enqueueExerciseJob,
  exerciseJobPayload,
  getExerciseJob,
  registerExerciseJob,
  resumeExerciseJobs,
  retryExerciseJob,
  type JobContext,
} from "@/lib/exercise/platform/jobs"
import { beginPostClone, registerPostCloneJob } from "@/lib/exercise/platform/post-clone"
import type { ExerciseJob, SlotJobAction } from "@/lib/exercise/platform/types"
import { invalidateExercisePresence } from "@/lib/exercise/range-presence"
import {
  ensureExerciseSlotTestingMode,
  provisionExerciseSlotRange,
  resetExerciseSlotToClean,
  snapshotExerciseSlotClean,
  syncSlotVmsFromLudus,
} from "@/lib/exercise/slot-lifecycle"
import { getSettings } from "@/lib/settings/settings-store"
import { getExerciseSlot, listExerciseSlots, updateExerciseSlot } from "@/lib/exercise/store"

interface Payload {
  action: SlotJobAction
  slotIds: string[]
}

const TITLE: Record<SlotJobAction, string> = {
  provision: "Deploy",
  clean_snapshot: "Take clean snapshot of",
  reset: "Reset",
  sync_vms: "Sync VMs of",
  enable_testing: "Turn on testing mode for",
}

async function run(ctx: JobContext<Payload>): Promise<void> {
  const { action, slotIds } = ctx.payload
  const key = ctx.apiKey || undefined
  for (const slotId of slotIds) {
    await ctx.tryStep(slotId, async ({ resumed }) => {
      const slot = getExerciseSlot(slotId)
      if (!slot || slot.exerciseId !== ctx.job.exerciseId) return { detail: "This team was removed.", skipped: true }
      switch (action) {
        case "provision": {
          if (resumed && slot.status === "provisioning" && slot.hotcloneJobId) return "Deploy started."
          const r = await provisionExerciseSlotRange(slot, key, ctx.job.createdBy)
          return r.queued ? "Queued. It starts by itself." : "Deploy started."
        }
        case "clean_snapshot": {
          if (slot.status === "provisioning") throw new Error("This team is still deploying.")
          const r = await snapshotExerciseSlotClean(slot, key, BACKGROUND_SNAPSHOT_TIMEOUT_MS)
          return `${r.snapshotName} on ${r.vmids.length} VMs.`
        }
        case "reset": {
          if (resumed && slot.status === "resetting") updateExerciseSlot(slot.id, { status: "error" })
          const r = await resetExerciseSlotToClean(getExerciseSlot(slotId)!, key, { timeoutMs: BACKGROUND_SNAPSHOT_TIMEOUT_MS })
          return r.slot.lastError ? { detail: r.slot.lastError, warning: true } : `Restored ${r.snapshotName}.`
        }
        case "sync_vms": {
          const r = await syncSlotVmsFromLudus(slot, key, { manual: true })
          if (r.missing) throw new Error(`${slot.rangeId} is not on Ludus. Deploy it to use this team.`)
          return `Found ${r.synced.length} VMs.`
        }
        case "enable_testing": {
          const r = await ensureExerciseSlotTestingMode(slot, key)
          if (!r.ok) throw new Error(r.error || "Could not enable testing mode.")
          return r.alreadyEnabled ? "Already on." : "Testing mode is on."
        }
        default: {
          const never: never = action
          throw new Error(`Unknown action ${String(never)}`)
        }
      }
    })
  }
  invalidateExercisePresence(ctx.job.exerciseId)
}

function assertIdle(exerciseId: string): void {
  assertExerciseOpen(exerciseId)
  const busy = activeExerciseJobs(exerciseId).find((j) => j.kind === "slots" || j.kind === "close")
  if (busy) throw new Error(`"${busy.title}" is still running. Wait for it or cancel it.`)
}

export function startSlotJob(exerciseId: string, action: SlotJobAction, slotIds: string[], by: string, apiKey?: string): ExerciseJob {
  registerExerciseJobHandlers()
  assertIdle(exerciseId)
  const slots = listExerciseSlots(exerciseId).filter((s) => slotIds.includes(s.id))
  if (slots.length === 0) throw new Error("Choose at least one team.")
  return enqueueExerciseJob({
    exerciseId,
    kind: "slots",
    title: `${TITLE[action]} ${slots.length === 1 ? slots[0]!.name : `${slots.length} teams`}`,
    payload: { action, slotIds: slots.map((s) => s.id) } satisfies Payload,
    steps: slots.map((s) => ({ key: s.id, label: s.name })),
    createdBy: by,
    apiKey,
  })
}

export function retryJob(exerciseId: string, jobId: string, by: string, apiKey?: string): ExerciseJob {
  const job = getExerciseJob(jobId)
  if (!job || job.exerciseId !== exerciseId) throw new Error("Job not found.")
  if (job.kind === "post_clone") {
    // A failed deploy has to be started again, so the whole sequence reruns.
    return beginPostClone(exerciseJobPayload<{ slotId: string }>(jobId)!.slotId, apiKey ?? "", by)
  }
  if (job.kind === "slots") assertIdle(exerciseId)
  else if (activeExerciseJobs(exerciseId).length > 0) throw new Error("Another background job is running.")
  return retryExerciseJob(jobId, apiKey)
}

export function registerExerciseJobHandlers(): void {
  registerExerciseJob<Payload>("slots", run)
  registerCloseJob()
  registerPostCloneJob()
  registerIngressJob()
}

const g = globalThis as typeof globalThis & { __luxExercisePlatformTimer?: ReturnType<typeof setInterval> }

/** Called once at server start. */
export function startExercisePlatform(): void {
  if (process.env.NEXT_PHASE === "phase-production-build" || process.env.VITEST) return
  registerExerciseJobHandlers()
  if (g.__luxExercisePlatformTimer) return
  try {
    resumeExerciseJobs()
  } catch (err) {
    logError(`[exercise-jobs] resume failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  g.__luxExercisePlatformTimer = setInterval(() => {
    try {
      sweepExpiredParticipantSessions(Date.now(), !getSettings().exerciseEnabled)
    } catch (err) {
      logWarn(`[exercise] session sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }, 10_000)
  g.__luxExercisePlatformTimer.unref?.()
}
