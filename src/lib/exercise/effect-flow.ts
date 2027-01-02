import "server-only"

import { randomUUID } from "crypto"
import { canSendApprovedEffect, memberCanActOnSlot } from "@/lib/exercise/access"
import {
  calderaAgentForVm,
  calderaGetSlotOperation,
  calderaListAgents,
  calderaStopEffect,
  effectOperationName,
  invalidateCalderaSlotSnapshotCache,
  resolveCalderaTargetForSlot,
} from "@/lib/exercise/caldera-client"
import { exerciseCatalogItem } from "@/lib/exercise/catalog"
import { formatOffset } from "@/lib/exercise/clock-format"
import {
  discardRejectedLink,
  holdExerciseCaldera,
  proposeExerciseEffect,
  releaseExerciseCaldera,
  sendApprovedExerciseEffect,
  type EffectProposal,
} from "@/lib/exercise/effect-actions"
import { findVmForHost, suggestEffectTarget } from "@/lib/exercise/effect-targets"
import {
  catchUpSchedules,
  dropEffectSchedule,
  markEffectRetried,
  markEffectVoided,
  markEffectWithdrawn,
  setEffectSchedule,
  setRedFrozen,
  setSlotHold,
} from "@/lib/exercise/flow-store"
import type { BulkOutcome } from "@/lib/exercise/flow-types"
import { withManifestTargets } from "@/lib/exercise/platform/manifest-cache"
import {
  decideExerciseEffect,
  getCatalogForExercise,
  getExerciseEffect,
  getExerciseMember,
  getExercisePlan,
  getExerciseRecord,
  getExerciseSlot,
  getExerciseVmByProxmoxId,
  listExerciseEffects,
  listExerciseSlots,
  listExerciseVms,
} from "@/lib/exercise/store"
import {
  computeExerciseElapsedMs,
  effectCanStop,
  effectProposalBlock,
  effectSendBlock,
  type ExerciseEffect,
  type ExerciseRecord,
  type ExerciseSlot,
  type ExerciseVm,
} from "@/lib/exercise/types"
import { revokeExerciseVncSessions } from "@/lib/proxmox/vnc-token-store"

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

async function eachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!)
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

const hostOf = (vm: ExerciseVm, rangeId: string) =>
  vm.hostname || (vm.name.toLowerCase().startsWith(`${rangeId.toLowerCase()}-`) ? vm.name.slice(rangeId.length + 1) : vm.name)

const LIVE = new Set(["pending", "approved", "sending", "sent"])

export type WaveProposal = Omit<EffectProposal, "slotId" | "waveId"> & { slotIds?: string[] | null }

/**
 * Propose one effect for several teams. `targetProxmoxId` names a host in one team's range; every
 * other team gets the host of the same name. Teams that already have this effect are skipped.
 */
export async function proposeEffectWave(input: WaveProposal): Promise<{ waveId: string; results: BulkOutcome[] }> {
  const exercise = getExerciseRecord(input.exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  const blocked = effectProposalBlock(exercise)
  if (blocked) throw new Error(blocked)
  const all = listExerciseSlots(input.exerciseId)
  const slots = input.slotIds ? all.filter((s) => input.slotIds!.includes(s.id)) : all
  if (slots.length === 0) throw new Error("Choose at least one team.")

  const item = exerciseCatalogItem(input.catalogId, getCatalogForExercise(input.exerciseId))
  const manual = input.catalogId.startsWith("manual:")
  const direct = input.catalogId.startsWith("caldera:")
  if (!item && !manual && !direct) throw new Error("Unknown effect.")
  const chosen = input.targetProxmoxId != null ? getExerciseVmByProxmoxId(input.targetProxmoxId) : null
  if (input.targetProxmoxId != null && chosen?.exerciseId !== input.exerciseId) throw new Error("Target VM is not in this exercise.")
  const host = chosen ? hostOf(chosen, chosen.rangeId) : null
  if (direct && input.calderaAbilityId && !host) throw new Error("Choose a host to run this ability on for every team.")

  const waveId = `wave_${randomUUID()}`
  const results = new Map<string, BulkOutcome>()
  await eachLimited(slots, 4, async (slot) => {
    try {
      const existing = item && listExerciseEffects(input.exerciseId, slot.id).find((fx) => fx.catalogId === item.id && LIVE.has(fx.status))
      if (existing) throw new Error("Already has this effect.")
      const teamVms = listExerciseVms(input.exerciseId, slot.id)
      const blue = withManifestTargets(teamVms.filter((vm) => vm.cell === "blue"))
      let target: ExerciseVm | null = null
      if (host) {
        target = chosen!.slotId === slot.id ? chosen : findVmForHost(blue, host)
        if (!target) throw new Error(`Has no host named ${host}.`)
      } else if (item) {
        target = suggestEffectTarget(item, blue)
        if (!target && (item.check || item.targetHost || item.calderaAbilityId)) {
          throw new Error("Has no host this effect fits.")
        }
      }
      let paw = input.calderaAgentPaw ?? null
      if (direct && input.calderaAbilityId && target) {
        const agents = await calderaListAgents(slot)
        if (!agents.ok || !Array.isArray(agents.data)) throw new Error(`Could not reach Caldera: ${agents.error || "no answer"}`)
        paw = calderaAgentForVm(agents.data, target, teamVms)?.paw ?? null
        if (!paw) throw new Error(`No Caldera agent is checked in from ${target.name}.`)
      }
      await proposeExerciseEffect({ ...input, slotId: slot.id, targetProxmoxId: target?.proxmoxId ?? null, calderaAgentPaw: paw, waveId })
      results.set(slot.id, { id: slot.id, ok: true })
    } catch (err) {
      results.set(slot.id, { id: slot.id, ok: false, error: message(err) })
    }
  })
  return { waveId, results: slots.map((s) => results.get(s.id)!) }
}

export async function bulkEffectAction(effects: readonly ExerciseEffect[], fn: (fx: ExerciseEffect) => unknown): Promise<BulkOutcome[]> {
  const out = new Map<string, BulkOutcome>()
  await eachLimited(effects, 4, async (fx) => {
    try {
      await fn(fx)
      out.set(fx.id, { id: fx.id, ok: true })
    } catch (err) {
      out.set(fx.id, { id: fx.id, ok: false, error: message(err) })
    }
  })
  return effects.map((fx) => out.get(fx.id)!)
}

export async function decideEffect(fx: ExerciseEffect, decision: "approve" | "reject", by: string, note?: string | null): Promise<ExerciseEffect> {
  const exercise = getExerciseRecord(fx.exerciseId)
  const blocked = !exercise ? "Exercise not found." : decision === "approve" ? effectProposalBlock(exercise) : null
  if (blocked) throw new Error(blocked)
  const decided = decideExerciseEffect({ effectId: fx.id, decidedBy: by, decision, note })
  if (decision === "reject") await discardRejectedLink(decided)
  return decided
}

export async function sendEffectOrThrow(fx: ExerciseEffect, by: string): Promise<void> {
  const outcome = await sendApprovedExerciseEffect(fx.id, by)
  if (!outcome.ok) throw new Error(outcome.error)
}

export function scheduleEffect(fx: ExerciseEffect, atMs: number | null, by: string): ExerciseEffect {
  const exercise = getExerciseRecord(fx.exerciseId)!
  if (atMs == null) return setEffectSchedule(fx, null, by)
  const blocked = effectProposalBlock(exercise)
  if (blocked) throw new Error(blocked)
  if (!Number.isFinite(atMs) || atMs < 0 || atMs > 10080 * 60_000) throw new Error("Enter a clock time within seven days.")
  if (atMs <= computeExerciseElapsedMs(exercise) && exercise.status !== "draft") throw new Error("That time has already passed.")
  return setEffectSchedule(fx, Math.round(atMs), by, formatOffset(atMs / 60_000, getExercisePlan(exercise.id).dayMinutes))
}

/** A scheduled run this late, for example after the clock jumped ahead, waits for a person. */
const MAX_LATENESS_MS = 10 * 60_000

export async function runDueScheduledEffects(exercise: ExerciseRecord, now = Date.now()): Promise<void> {
  if (effectSendBlock(exercise)) return
  const elapsed = computeExerciseElapsedMs(exercise, now)
  const due = listExerciseEffects(exercise.id).filter((fx) => fx.status === "approved" && fx.scheduledAtMs != null && fx.scheduledAtMs <= elapsed)
  await eachLimited(due, 4, async (fx) => {
    const slot = fx.slotId ? getExerciseSlot(fx.slotId) : null
    if (slot?.heldAt || slot?.status === "resetting") return
    if (elapsed - fx.scheduledAtMs! > MAX_LATENESS_MS) {
      dropEffectSchedule(fx, "The scheduled time passed more than 10 minutes ago. Run it by hand or schedule it again.")
      return
    }
    const by = fx.scheduledBy || fx.chosenBy
    const member = getExerciseMember(exercise.id, by)
    // Admins have no membership. A member who lost the right to send no longer runs anything.
    if (member && (!canSendApprovedEffect(false, member.cell) || !memberCanActOnSlot(false, member, fx.slotId))) {
      dropEffectSchedule(fx, "The person who scheduled this can no longer run it.")
      return
    }
    const outcome = await sendApprovedExerciseEffect(fx.id, by)
    if (!outcome.ok) {
      const after = getExerciseEffect(fx.id)
      if (after && after.status !== "sending" && after.status !== "sent") dropEffectSchedule(after, outcome.error)
    }
  })
}

export async function withdrawEffect(fx: ExerciseEffect, by: string, note?: string | null): Promise<ExerciseEffect> {
  const withdrawn = markEffectWithdrawn(fx, by, note)
  await discardRejectedLink(withdrawn)
  return withdrawn
}

export async function voidEffect(fx: ExerciseEffect, by: string, note: string): Promise<{ effect: ExerciseEffect; warning?: string }> {
  const effect = markEffectVoided(fx, by, note)
  const slot = fx.slotId ? getExerciseSlot(fx.slotId) : null
  if (!slot || !effectCanStop(fx) || !resolveCalderaTargetForSlot(slot)) return { effect }
  const stopped = await calderaStopEffect(slot, fx).catch((err: unknown) => ({ ok: false, error: message(err) }))
  invalidateCalderaSlotSnapshotCache(slot.id)
  invalidateCalderaSlotSnapshotCache(slot.exerciseId)
  return stopped.ok ? { effect } : { effect, warning: `Caldera did not stop the operation: ${stopped.error || "no reason given"}` }
}

/** Put a failed effect back to approved. What was approved stays the same and is checked again at send. */
export async function retryEffect(fx: ExerciseEffect, by: string): Promise<ExerciseEffect> {
  const exercise = getExerciseRecord(fx.exerciseId)!
  const blocked = effectProposalBlock(exercise)
  if (blocked) throw new Error(blocked)
  if (fx.status !== "failed") throw new Error("Only a failed effect can be tried again.")
  if (!fx.calderaOperationId) return markEffectRetried(fx, by, false)
  const slot = fx.slotId ? getExerciseSlot(fx.slotId) : null
  if (!slot || !resolveCalderaTargetForSlot(slot)) throw new Error("Caldera is not connected for this team.")
  const op = await calderaGetSlotOperation(slot, fx.calderaOperationId)
  if (!op.ok && op.status !== 404) throw new Error(`Could not reach Caldera: ${op.error || "no answer"}`)
  const own = !op.data || op.data.name === effectOperationName(fx)
  if (!own) return markEffectRetried(fx, by, false)
  if (op.data) {
    const stopped = await calderaStopEffect(slot, { calderaOperationId: fx.calderaOperationId, calderaLinkId: null })
    if (!stopped.ok) throw new Error(`Caldera did not close the earlier attempt: ${stopped.error || "no reason given"}`)
  }
  return markEffectRetried(fx, by, true)
}

const calderaWarning = (problems: string[]) => (problems.length ? `Caldera did not follow. ${problems.slice(0, 3).join("; ")}` : undefined)

async function followCaldera(exerciseId: string, hold: boolean, slotId?: string): Promise<string | undefined> {
  const exercise = getExerciseRecord(exerciseId)
  if (exercise?.redOpsMode !== "caldera" || exercise.status !== "running") return undefined
  const run = hold ? holdExerciseCaldera(exerciseId, slotId) : releaseExerciseCaldera(exerciseId)
  return calderaWarning(await run.catch((err: unknown) => [message(err)]))
}

export async function holdTeam(slot: ExerciseSlot, held: boolean, reason?: string | null) {
  const exercise = getExerciseRecord(slot.exerciseId)!
  if (held && exercise.status === "ended") throw new Error("This exercise has ended.")
  const updated = setSlotHold(slot.id, held, reason)
  if (!held && slot.heldAt) catchUpSchedules(slot.exerciseId, slot.id)
  if (held) {
    const vmids = new Set(listExerciseVms(slot.exerciseId, slot.id).map((vm) => String(vm.proxmoxId)))
    revokeExerciseVncSessions(slot.exerciseId, (s) => s.exerciseCell === "blue" && !!s.vmid && vmids.has(s.vmid), "Your team is on hold")
  }
  return { slot: updated, warning: await followCaldera(slot.exerciseId, held, slot.id) }
}

export async function freezeRed(exerciseId: string, frozen: boolean) {
  if (frozen && getExerciseRecord(exerciseId)?.status === "ended") throw new Error("This exercise has ended.")
  const wasFrozen = !!getExerciseRecord(exerciseId)?.redFrozenAt
  const exercise = setRedFrozen(exerciseId, frozen)
  if (!frozen && wasFrozen) catchUpSchedules(exerciseId, null)
  return { exercise, warning: await followCaldera(exerciseId, frozen) }
}
