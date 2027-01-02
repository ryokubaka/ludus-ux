import "server-only"

import { JobCancelled, enqueueExerciseJob, getExerciseJob, registerExerciseJob, type JobContext } from "@/lib/exercise/platform/jobs"
import { hotcloneWarnings } from "@/lib/exercise/platform/manifest"
import { loadManifest } from "@/lib/exercise/platform/manifest-source"
import { awaitPartialDeploy, sleep } from "@/lib/exercise/platform/partial-deploy"
import { planPostClone, type PostClonePlan } from "@/lib/exercise/platform/range-config"
import { admitTeamToControlZone, getSlotPlan, registerPostCloneStarter, setPostClone } from "@/lib/exercise/platform/slot-plans"
import { isJobActive, type ExerciseJob } from "@/lib/exercise/platform/types"
import { readLudusRange } from "@/lib/exercise/range-read"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import {
  controlZoneAcceptsAgents,
  ensureExerciseSlotTestingMode,
  forgetSlotConfig,
  readRangeConfig,
  resolveExerciseControlCalderaTarget,
  syncSlotVmsFromLudus,
  uploadRangeConfig,
} from "@/lib/exercise/slot-lifecycle"
import { getExerciseRecord, getExerciseSlot, updateExerciseSlot } from "@/lib/exercise/store"
import type { ExerciseSlot } from "@/lib/exercise/types"
import { startPartialRangeDeploy } from "@/lib/range/range-deploy"

export const postCloneTiming = { controlPollMs: 20_000 }

interface Payload {
  slotId: string
  cloneJobId: string | null
}

function cloneSlot(p: Payload): ExerciseSlot {
  const slot = getExerciseSlot(p.slotId)
  if (!slot || slot.hotcloneJobId !== p.cloneJobId) throw new Error("This team was removed or redeployed.")
  return slot
}

async function plan(slot: ExerciseSlot, apiKey: string): Promise<PostClonePlan> {
  const { manifest, problem } = await loadManifest(slot.blueprintId, apiKey)
  if (!manifest) throw new Error(problem ?? `Could not read the exercise manifest of ${slot.blueprintId}.`)
  const cfg = await readRangeConfig(apiKey, slot.rangeId)
  if (!cfg.yaml.trim()) throw new Error(`Could not read the range config of ${slot.rangeId}: ${cfg.error || "it is empty"}`)
  const target = await resolveExerciseControlCalderaTarget(slot.exerciseId, apiKey)
  return planPostClone(cfg.yaml, manifest, { rangeId: slot.rangeId, redOpsMode: target.redOpsMode, controlCalderaUrl: target.controlCalderaUrl })
}

function fail(slotId: string, message: string): void {
  if (!getExerciseSlot(slotId)) return
  setPostClone(slotId, "failed", message)
  updateExerciseSlot(slotId, { status: "error", lastError: `Post-clone setup failed. ${message}`.slice(0, 500) })
}

async function run(ctx: JobContext<Payload>): Promise<void> {
  const p = ctx.payload
  const apiKey = resolveExerciseLudusApiKey(ctx.apiKey)
  try {
    cloneSlot(p)
    if (!apiKey) throw new Error("No Ludus API key is available. Retry the job.")
    setPostClone(p.slotId, "running", null, ctx.job.id)
    updateExerciseSlot(p.slotId, { status: "provisioning", lastError: null })

    await ctx.step("config", async ({ progress }) => {
      const exercise = getExerciseRecord(ctx.job.exerciseId)
      if (exercise?.redOpsMode === "caldera") {
        while (!(await controlZoneAcceptsAgents(exercise.id, apiKey))) {
          if (ctx.cancelled()) throw new JobCancelled()
          cloneSlot(p)
          progress("Waiting for the Control Zone.")
          await sleep(postCloneTiming.controlPollMs)
        }
      }
      const slot = cloneSlot(p)
      const read = await readLudusRange(apiKey, slot.rangeId)
      if (read.state === "unknown") throw new Error(read.error)
      if (read.state === "missing") throw new Error(`Range ${slot.rangeId} no longer exists.`)
      if (read.range.testingEnabled) throw new Error(`Stop testing mode on ${slot.rangeId} first. The post-clone roles need Internet access.`)
      const next = await plan(slot, apiKey)
      if (exercise?.redOpsMode === "caldera") await admitTeamToControlZone(exercise.id, slot.rangeId, apiKey)
      if (next.changed) {
        const error = await uploadRangeConfig(apiKey, slot.rangeId, next.yaml)
        if (error) throw new Error(`Could not save the range config: ${error}`)
        forgetSlotConfig(slot.rangeId)
      }
      ctx.setResult({ warnings: hotcloneWarnings(next.onlyRoles) })
      return next.changed ? "Pointed the config at this exercise." : "The config needed no change."
    })

    await ctx.step("start", async () => {
      const slot = cloneSlot(p)
      const next = await plan(slot, apiKey)
      if (next.onlyRoles.length === 0) {
        ctx.setResult({ requestedAt: 0 })
        return { detail: "No roles to rerun.", skipped: true }
      }
      const requestedAt = Date.now()
      await startPartialRangeDeploy(apiKey, slot.rangeId, { tags: next.tags, onlyRoles: next.onlyRoles, configYaml: next.yaml })
      ctx.setResult({ requestedAt })
      return `Rerunning ${next.onlyRoles.map((r) => r.split(".").pop()).join(", ")}.`
    })

    await ctx.step("wait", async ({ progress }) => {
      const slot = cloneSlot(p)
      const requestedAt = Number(ctx.job.result?.requestedAt ?? 0)
      if (!requestedAt) return { detail: "Nothing to wait for.", skipped: true }
      await awaitPartialDeploy(ctx, apiKey, slot.rangeId, requestedAt, progress)
      return "Services now use this range's addresses."
    })

    await ctx.step("testing", async () => {
      cloneSlot(p)
      setPostClone(p.slotId, "done")
      const slot = updateExerciseSlot(p.slotId, { status: "ready", lastError: null })
      await syncSlotVmsFromLudus(slot, apiKey)
      const r = await ensureExerciseSlotTestingMode(getExerciseSlot(p.slotId)!, apiKey)
      // Testing mode retries by itself, as after any deploy.
      return r.ok ? "Testing mode is on." : { detail: r.error || "Testing mode did not start. LUX retries.", warning: true }
    })
  } catch (err) {
    const slot = getExerciseSlot(p.slotId)
    if (slot && slot.hotcloneJobId === p.cloneJobId && getSlotPlan(p.slotId).postClone !== "done") {
      fail(p.slotId, err instanceof JobCancelled ? "It was cancelled." : err instanceof Error ? err.message : String(err))
    }
    throw err
  }
}

/** Start, or start over, the post-clone setup of a cloned team. */
export function beginPostClone(slotId: string, apiKey: string, by = "system"): ExerciseJob {
  const slot = getExerciseSlot(slotId)
  if (!slot) throw new Error("Team not found.")
  const current = getSlotPlan(slotId)
  const running = current.postCloneJobId ? getExerciseJob(current.postCloneJobId) : null
  if (running && isJobActive(running)) return running
  if (!current.postClone || current.postClone === "done") throw new Error("This team has no post-clone setup to run.")
  if (!slot.hotcloneJobId) throw new Error("This team's range has not been cloned yet.")
  const job = enqueueExerciseJob({
    exerciseId: slot.exerciseId,
    kind: "post_clone",
    title: `Prepare cloned range for ${slot.name}`,
    payload: { slotId, cloneJobId: slot.hotcloneJobId } satisfies Payload,
    createdBy: by,
    apiKey,
    steps: [
      { key: "config", label: "Update the range config" },
      { key: "start", label: "Start post-clone roles" },
      { key: "wait", label: "Wait for post-clone roles" },
      { key: "testing", label: "Turn on testing mode" },
    ],
  })
  setPostClone(slotId, "running", null, job.id)
  updateExerciseSlot(slotId, { status: "provisioning", lastError: null })
  return job
}

export function registerPostCloneJob(): void {
  registerExerciseJob<Payload>("post_clone", run)
  registerPostCloneStarter((slotId, apiKey) => void beginPostClone(slotId, apiKey))
}
