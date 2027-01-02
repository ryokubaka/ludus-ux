import "server-only"

import { listClosedExerciseIds } from "@/lib/exercise/platform/closure-state"
import { activeExerciseJobs, enqueueExerciseJob, registerExerciseJob, type JobContext } from "@/lib/exercise/platform/jobs"
import { loadControlManifest } from "@/lib/exercise/platform/manifest-source"
import { awaitPartialDeploy } from "@/lib/exercise/platform/partial-deploy"
import { readIngress, writeIngress } from "@/lib/exercise/platform/range-config"
import { registerIngressHook } from "@/lib/exercise/platform/slot-plans"
import type { ExerciseJob, IngressView } from "@/lib/exercise/platform/types"
import { readLudusRange } from "@/lib/exercise/range-read"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { readRangeConfig, uploadRangeConfig } from "@/lib/exercise/slot-lifecycle"
import { getExerciseRecord, listExerciseRecords, listExerciseSlots, updateExerciseSlot } from "@/lib/exercise/store"
import type { ExerciseRecord } from "@/lib/exercise/types"
import { startPartialRangeDeploy } from "@/lib/range/range-deploy"

/** Limits which team ranges may reach the shared Control Zone's Caldera port. */

const DEFAULT_COMMENT = "Allow other ranges to Caldera 8888"
const DEFAULT_SOURCE = "10.0.0.0/8"
const cidr = (n: number) => `10.${n}.0.0/16`

interface Payload {
  rangeId: string
  restrict: boolean
}

function sharers(rangeId: string): ExerciseRecord[] {
  const closed = listClosedExerciseIds()
  return listExerciseRecords().filter((e) => !closed.has(e.id) && e.controlRangeId?.toLowerCase() === rangeId.toLowerCase())
}

async function inspect(exerciseId: string, apiKey: string) {
  const rangeId = getExerciseRecord(exerciseId)?.controlRangeId
  if (!rangeId) return null
  const contract = (await loadControlManifest(listExerciseSlots(exerciseId)[0]?.blueprintId, apiKey))?.controlCaldera
  const comment = contract?.inboundRuleComment ?? DEFAULT_COMMENT
  const open = contract?.inboundSource ?? DEFAULT_SOURCE
  const cfg = await readRangeConfig(apiKey, rangeId)
  if (!cfg.yaml) return null
  let state
  try {
    state = readIngress(cfg.yaml, comment, open)
  } catch {
    return null
  }
  if (!state) return null

  const exercises = sharers(rangeId)
  const numbers = new Set<number>()
  let blocked: string | null = null
  const live = exercises.find((e) => e.status === "running" || e.status === "paused")
  if (live) blocked = `${live.name} is in progress on this Control Zone. Change access before it starts.`
  for (const e of exercises) {
    if (e.status === "ended") continue
    for (const slot of listExerciseSlots(e.id)) {
      let n = slot.rangeNumber
      if (n == null) {
        const read = await readLudusRange(apiKey, slot.rangeId)
        if (read.state === "unknown") blocked ??= `Could not read ${slot.rangeId}.`
        if (read.state === "present" && typeof read.range.rangeNumber === "number") {
          n = read.range.rangeNumber
          updateExerciseSlot(slot.id, { rangeNumber: n })
        }
      }
      if (n != null && n > 0) numbers.add(n)
    }
  }
  const control = await readLudusRange(apiKey, rangeId)
  const rangeState = control.state === "present" ? String(control.range.rangeState ?? "").toUpperCase() : ""
  if (rangeState !== "SUCCESS") blocked ??= "The Control Zone must be deployed and idle."
  return { rangeId, comment, open, yaml: cfg.yaml, state, blocked, teamSources: [...numbers].sort((a, b) => a - b).map(cidr) }
}

export async function getIngressView(exerciseId: string, fallbackKey?: string): Promise<IngressView> {
  const apiKey = resolveExerciseLudusApiKey(fallbackKey)
  const found = apiKey ? await inspect(exerciseId, apiKey) : null
  if (!found) return { available: false, restricted: false, sources: [], teamSources: [], blocked: null }
  return {
    available: true,
    restricted: found.state.restricted,
    sources: found.state.sources,
    teamSources: found.teamSources,
    blocked: found.blocked ?? (found.teamSources.length === 0 && !found.state.restricted ? "Deploy the team ranges first." : null),
  }
}

async function apply(found: NonNullable<Awaited<ReturnType<typeof inspect>>>, sources: string[], apiKey: string) {
  const next = writeIngress(found.yaml, found.comment, sources)
  const error = await uploadRangeConfig(apiKey, found.rangeId, next)
  if (error) throw new Error(`Could not save the Control Zone config: ${error}`)
  const requestedAt = Date.now()
  try {
    await startPartialRangeDeploy(apiKey, found.rangeId, { tags: ["network"], configYaml: next })
  } catch (err) {
    await uploadRangeConfig(apiKey, found.rangeId, found.yaml)
    throw err
  }
  return requestedAt
}

async function run(ctx: JobContext<Payload>): Promise<void> {
  const apiKey = resolveExerciseLudusApiKey(ctx.apiKey)
  await ctx.step("apply", async () => {
    const found = await inspect(ctx.job.exerciseId, apiKey)
    if (!found || found.rangeId !== ctx.payload.rangeId) throw new Error("The Control Zone changed or has no ingress rule.")
    if (found.blocked) throw new Error(found.blocked)
    if (ctx.payload.restrict && found.teamSources.length === 0) throw new Error("Deploy the team ranges first.")
    const sources = ctx.payload.restrict ? found.teamSources : [found.open]
    ctx.setResult({ requestedAt: await apply(found, sources, apiKey) })
    return `Admitting ${sources.join(", ")}.`
  })
  await ctx.step("wait", ({ progress }) => awaitPartialDeploy(ctx, apiKey, ctx.payload.rangeId, Number(ctx.job.result?.requestedAt), progress))
}

export async function startIngressChange(exerciseId: string, restrict: boolean, by: string, fallbackKey?: string): Promise<ExerciseJob> {
  const apiKey = resolveExerciseLudusApiKey(fallbackKey)
  const found = await inspect(exerciseId, apiKey)
  if (!found) throw new Error("This Control Zone has no ingress rule LUX can manage.")
  if (found.blocked) throw new Error(found.blocked)
  if (sharers(found.rangeId).some((e) => activeExerciseJobs(e.id).some((j) => j.kind === "ingress"))) {
    throw new Error("Control Zone access is already being changed.")
  }
  return enqueueExerciseJob({
    exerciseId,
    kind: "ingress",
    title: restrict ? "Limit Control Zone access to teams" : "Open Control Zone access to all ranges",
    payload: { rangeId: found.rangeId, restrict } satisfies Payload,
    createdBy: by,
    apiKey: fallbackKey,
    steps: [
      { key: "apply", label: "Update the firewall rules" },
      { key: "wait", label: "Apply them on the Control Zone" },
    ],
  })
}

let chain: Promise<unknown> = Promise.resolve()

/** Before a team deploys against a restricted Control Zone, admit that team too. */
async function admitTeam(exerciseId: string, teamRangeId: string, apiKey: string): Promise<void> {
  const rangeId = getExerciseRecord(exerciseId)?.controlRangeId
  if (!rangeId) return
  const cfg = await readRangeConfig(apiKey, rangeId)
  if (!cfg.yaml.includes(DEFAULT_COMMENT) || cfg.yaml.includes(DEFAULT_SOURCE)) return
  const found = await inspect(exerciseId, apiKey)
  if (!found?.state.restricted) return
  const read = await readLudusRange(apiKey, teamRangeId)
  const n = read.state === "present" ? read.range.rangeNumber : undefined
  if (typeof n !== "number" || n <= 0) throw new Error(`Could not read the range number of ${teamRangeId}.`)
  if (found.state.sources.includes(cidr(n))) return
  if (found.blocked) throw new Error(`The Control Zone admits only listed teams and ${teamRangeId} cannot be added now. ${found.blocked}`)
  const at = await apply(found, [...found.state.sources, cidr(n)], apiKey)
  await awaitPartialDeploy({ cancelled: () => false }, apiKey, rangeId, at, () => {})
}

export function registerIngressJob(): void {
  registerExerciseJob<Payload>("ingress", run)
  registerIngressHook((exerciseId, teamRangeId, apiKey) => {
    const next = chain.then(() => admitTeam(exerciseId, teamRangeId, apiKey))
    chain = next.catch(() => null)
    return next
  })
}
