import "server-only"
import { logWarn } from "@/lib/logs/log-safe"

import {
  calderaAgentForVm,
  calderaDecideLink,
  calderaGetAbility,
  calderaGetAdversary,
  calderaGetSlotOperation,
  calderaKillAllOperations,
  calderaListAgents,
  calderaListOperations,
  calderaRunnerVm,
  calderaSetOperationState,
  calderaStopEffect,
  dispatchApprovedEffectToCaldera,
  effectOperationName,
  fillCalderaFacts,
  invalidateCalderaSlotSnapshotCache,
  isCalderaLinkUncollected,
  isCalderaOperationActive,
  pickCalderaExecutor,
  resolveCalderaTargetForSlot,
  vmForCalderaAgent,
  type CalderaAgent,
  type CalderaDispatchResult,
  type CalderaLink,
  type CalderaOperation,
} from "@/lib/exercise/caldera-client"
import { exerciseCatalogItem } from "@/lib/exercise/catalog"
import { catalogItemUsesCaldera } from "@/lib/exercise/flow-types"
import { findVmForHost, vmMatchesHost } from "@/lib/exercise/effect-targets"
import { deliverPayloadToTarget, planPayloadDelivery } from "@/lib/exercise/red-infra"
import {
  addCalderaHold,
  chooseExerciseEffect,
  claimExerciseEffectForSend,
  clearCalderaHolds,
  getProposableCatalog,
  getExerciseEffect,
  getExerciseRecord,
  getExerciseSlot,
  getExerciseVmByProxmoxId,
  killExerciseEffect,
  listCalderaHolds,
  listExerciseEffects,
  listExerciseSlots,
  listExerciseVms,
  listStaleSendingEffects,
  markExerciseEffectFailed,
  recordEffectCalderaState,
  releaseExerciseEffectClaim,
  removeCalderaHold,
  sendExerciseEffect,
} from "@/lib/exercise/store"
import { calderaLinkOutcome, effectIsDelivery, effectUsesCaldera, effectProposalBlock, effectSendBlock, type ExerciseEffect, type ExerciseRecord, type ExerciseSlot } from "@/lib/exercise/types"

function dropCalderaCache(slot: ExerciseSlot): void {
  invalidateCalderaSlotSnapshotCache(slot.id)
  invalidateCalderaSlotSnapshotCache(slot.exerciseId)
}

export interface EffectProposal {
  exerciseId: string
  slotId: string | null
  catalogId: string
  chosenBy: string
  targetProxmoxId: number | null
  params: Record<string, string> | null
  label?: string
  mitreTactic?: string | null
  mitreTechnique?: string | null
  calderaOperationId?: string | null
  calderaLinkId?: string | null
  calderaAdversaryId?: string | null
  calderaAbilityId?: string | null
  calderaAgentPaw?: string | null
  byHand?: boolean
  waveId?: string | null
}

async function teamAgents(slot: ExerciseSlot): Promise<CalderaAgent[]> {
  const res = await calderaListAgents(slot)
  if (!res.ok || !Array.isArray(res.data)) throw new Error(`Could not reach Caldera: ${res.error || "no answer"}`)
  return res.data
}

async function describeAbility(slot: ExerciseSlot, abilityId: string, agent: CalderaAgent, facts?: Record<string, string> | null) {
  const res = await calderaGetAbility(slot, abilityId)
  if (!res.ok || !res.data) throw new Error(res.status === 404 ? `Caldera has no ability ${abilityId}.` : `Could not reach Caldera: ${res.error}`)
  const executor = pickCalderaExecutor(res.data, agent)
  if (!executor) throw new Error(`The Caldera agent on ${agent.host} cannot run "${res.data.name}".`)
  return { ability: res.data, command: fillCalderaFacts(executor.command!, facts) }
}

function connectedSlot(exerciseId: string, slotId: string | null): ExerciseSlot {
  const slots = listExerciseSlots(exerciseId)
  const slot = slotId ? slots.find((s) => s.id === slotId) : slots.length === 1 ? slots[0] : undefined
  if (!slot) throw new Error("Choose a team for this effect.")
  if (!resolveCalderaTargetForSlot(slot)) throw new Error("This effect runs in Caldera, and Caldera is not connected for this team.")
  return slot
}

/**
 * Queue an effect for approval. Everything an approver relies on comes from the catalog or from
 * Caldera itself, so the proposal describes exactly what will run.
 */
export async function proposeExerciseEffect(input: EffectProposal): Promise<ExerciseEffect> {
  const exercise = getExerciseRecord(input.exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  const blocked = effectProposalBlock(exercise)
  if (blocked) throw new Error(blocked)
  if (input.calderaLinkId) throw new Error("Queue existing Caldera steps from the Caldera panel.")

  const base = {
    exerciseId: input.exerciseId,
    slotId: input.slotId,
    catalogId: input.catalogId,
    chosenBy: input.chosenBy,
    targetProxmoxId: input.targetProxmoxId,
    params: input.params,
    waveId: input.waveId ?? null,
  }

  if (input.catalogId.startsWith("caldera:")) {
    const slot = connectedSlot(input.exerciseId, input.slotId)
    if (input.calderaAdversaryId && input.calderaAbilityId) throw new Error("Propose either an ability or an adversary.")
    if (input.calderaAdversaryId) {
      const res = await calderaGetAdversary(slot, input.calderaAdversaryId)
      if (!res.ok || !res.data) throw new Error(res.status === 404 ? "Caldera has no such adversary." : `Could not reach Caldera: ${res.error}`)
      return chooseExerciseEffect({
        ...base,
        slotId: slot.id,
        catalogId: `caldera:${input.calderaAdversaryId}`,
        label: `Caldera adversary: ${res.data.name}`,
        targetProxmoxId: null,
        params: null,
        calderaAdversaryId: input.calderaAdversaryId,
      })
    }
    if (!input.calderaAbilityId || !input.calderaAgentPaw) throw new Error("Choose a Caldera ability and an agent.")
    const agent = (await teamAgents(slot)).find((a) => a.paw === input.calderaAgentPaw)
    if (!agent) throw new Error("That Caldera agent does not belong to this team.")
    const vm = vmForCalderaAgent(listExerciseVms(input.exerciseId, slot.id), agent)
    if (vm && vm.cell !== "blue") throw new Error("Red effects target blue-team VMs.")
    const { ability, command } = await describeAbility(slot, input.calderaAbilityId, agent)
    return chooseExerciseEffect({
      ...base,
      slotId: slot.id,
      catalogId: `caldera:${input.calderaAbilityId}`,
      label: ability.name,
      mitreTactic: ability.tactic || null,
      mitreTechnique: ability.technique_id || null,
      targetProxmoxId: vm?.proxmoxId ?? null,
      params: null,
      calderaAbilityId: input.calderaAbilityId,
      calderaAgentPaw: agent.paw,
      calderaHost: agent.host,
      calderaCommand: command,
    })
  }

  if (input.calderaOperationId || input.calderaAdversaryId || input.calderaAbilityId || input.calderaAgentPaw) {
    throw new Error("Caldera settings come from the scenario and cannot be set on a proposal.")
  }
  if (input.catalogId.startsWith("manual:")) {
    return chooseExerciseEffect({ ...base, label: input.label, mitreTactic: input.mitreTactic, mitreTechnique: input.mitreTechnique })
  }

  const item = exerciseCatalogItem(input.catalogId, getProposableCatalog(input.exerciseId))
  if (!item) throw new Error("Unknown effect.")
  const automated = !input.byHand && catalogItemUsesCaldera(item, exercise.redOpsMode)
  if (!automated) return chooseExerciseEffect({ ...base, byHand: true })

  const target = input.targetProxmoxId != null ? getExerciseVmByProxmoxId(input.targetProxmoxId) : null
  const slot = connectedSlot(input.exerciseId, input.slotId ?? target?.slotId ?? null)
  if (item.calderaAdversaryId) {
    const res = await calderaGetAdversary(slot, item.calderaAdversaryId)
    if (!res.ok) throw new Error(res.status === 404 ? `Caldera has no adversary ${item.calderaAdversaryId}.` : `Could not reach Caldera: ${res.error}`)
    return chooseExerciseEffect({ ...base, slotId: slot.id })
  }
  if (!target) throw new Error("Choose a target VM for this effect.")
  const runner = calderaRunnerVm({
    exerciseId: input.exerciseId,
    slotId: slot.id,
    targetProxmoxId: target.proxmoxId,
    calderaHost: item.calderaHost,
  })
  // Let the store explain a bad target before Caldera is asked.
  if (!runner) {
    if (target.slotId !== slot.id || target.exerciseId !== input.exerciseId) return chooseExerciseEffect({ ...base, slotId: slot.id })
    throw new Error(`This team's range has no host named ${item.calderaHost}.`)
  }
  const agent = calderaAgentForVm(await teamAgents(slot), runner, listExerciseVms(input.exerciseId, slot.id))
  if (!agent) throw new Error(`No Caldera agent is checked in from ${runner.name}.`)
  const { ability, command } = await describeAbility(slot, item.calderaAbilityId!, agent)
  const effect = chooseExerciseEffect({
    ...base,
    slotId: slot.id,
    calderaAgentPaw: agent.paw,
    calderaHost: vmMatchesHost(runner, agent.host) ? agent.host : (item.calderaHost ?? null),
    calderaCommand: command,
  })
  if (!effect.calderaFacts) return effect
  recordEffectCalderaState(effect.id, {
    command: fillCalderaFacts(pickCalderaExecutor(ability, agent)!.command!, effect.calderaFacts),
  })
  return getExerciseEffect(effect.id)!
}

/** Queue one paused Caldera step for approval. */
export function importCalderaLink(slot: ExerciseSlot, op: CalderaOperation, link: CalderaLink, chosenBy: string): ExerciseEffect {
  const vm = findVmForHost(listExerciseVms(slot.exerciseId, slot.id), link.host)
  return chooseExerciseEffect({
    exerciseId: slot.exerciseId,
    slotId: slot.id,
    catalogId: `caldera:${link.ability?.ability_id || link.id}`,
    label: link.ability?.name || `Caldera link ${link.id.slice(0, 8)}`,
    mitreTactic: link.ability?.tactic || null,
    mitreTechnique: link.ability?.technique_id || null,
    targetProxmoxId: vm?.cell === "blue" ? vm.proxmoxId : null,
    chosenBy,
    calderaOperationId: op.id,
    calderaLinkId: link.id,
    calderaAbilityId: link.ability?.ability_id || null,
    calderaAgentPaw: link.paw || null,
    calderaHost: link.host || null,
    calderaCommand: link.command || null,
  })
}

export async function proposeDelivery(
  slot: ExerciseSlot,
  input: { targetProxmoxId?: unknown; artifactId?: unknown; fileName?: unknown; domain?: unknown },
  chosenBy: string,
) {
  const exercise = getExerciseRecord(slot.exerciseId)
  const blocked = exercise ? effectProposalBlock(exercise) : "Exercise not found."
  if (blocked) return { ok: false as const, code: "conflict" as const, error: blocked }
  const plan = await planPayloadDelivery(slot, input)
  if (!plan.ok) return plan
  const windows = plan.target.os === "windows"
  const effect = chooseExerciseEffect({
    exerciseId: slot.exerciseId,
    slotId: slot.id,
    catalogId: `delivery:${plan.artifactId}`,
    label: `Deliver ${plan.fileName} to ${plan.target.name}`,
    mitreTactic: "command-and-control",
    mitreTechnique: "T1105",
    chosenBy,
    targetProxmoxId: plan.target.proxmoxId,
    params: { artifactId: plan.artifactId, fileName: plan.fileName, domain: plan.domain, filePath: plan.path },
    checkSpec: windows
      ? { kind: "windows_file_exists", os: "windows", filePath: plan.path }
      : { kind: "linux_file_exists", os: "linux", filePath: plan.path },
  })
  return { ok: true as const, effect }
}

async function dispatch(effect: ExerciseEffect, slot: ExerciseSlot | null, manual: boolean): Promise<CalderaDispatchResult> {
  if (effectIsDelivery(effect)) {
    if (!slot) return { dispatchedViaCaldera: false, error: "This delivery has no team." }
    const res = await deliverPayloadToTarget(slot, { ...effect.params, targetProxmoxId: effect.targetProxmoxId })
    if (res.ok) return { dispatchedViaCaldera: false }
    return { dispatchedViaCaldera: false, error: res.error, retryable: res.code === "not_published" || res.code === "conflict" }
  }
  if (manual) {
    return effectUsesCaldera(effect)
      ? { dispatchedViaCaldera: false, error: "This effect was proposed for Caldera, and the exercise now uses manual mode.", retryable: true }
      : { dispatchedViaCaldera: false }
  }
  return dispatchApprovedEffectToCaldera(effect, slot)
}

export type SendOutcome =
  | { ok: true; effect: ExerciseEffect; dispatchedViaCaldera: boolean }
  | { ok: false; status: 409 | 502; error: string; effect?: ExerciseEffect }

/** Run an approved effect exactly once. */
export async function sendApprovedExerciseEffect(effectId: string, sentBy: string): Promise<SendOutcome> {
  const before = getExerciseEffect(effectId)
  const exercise = before ? getExerciseRecord(before.exerciseId) : null
  if (!before || !exercise) return { ok: false, status: 409, error: "Effect not found." }
  const slot = before.slotId ? getExerciseSlot(before.slotId) : null
  const blocked = effectSendBlock(exercise, slot)
  if (blocked) return { ok: false, status: 409, error: blocked }
  if (slot?.status === "resetting") return { ok: false, status: 409, error: "This team's range is being reset." }

  let effect: ExerciseEffect
  try {
    effect = claimExerciseEffectForSend(effectId, sentBy)
  } catch (err) {
    return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) }
  }

  const manual = exercise.redOpsMode === "manual"
  let result: CalderaDispatchResult
  try {
    result = await dispatch(effect, slot, manual)
  } catch (err) {
    result = { dispatchedViaCaldera: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (slot && result.dispatchedViaCaldera) dropCalderaCache(slot)

  if (result.error) {
    if (result.retryable) {
      return { ok: false, status: 409, error: result.error, effect: releaseExerciseEffectClaim(effectId, result.error) }
    }
    return { ok: false, status: 502, error: result.error, effect: markExerciseEffectFailed(effectId, result.error) }
  }

  const now = getExerciseRecord(exercise.id)
  const interrupted = now ? effectSendBlock(now, slot ? getExerciseSlot(slot.id) : null) : "The exercise was deleted."
  const current = getExerciseEffect(effectId)
  if (interrupted || current?.status !== "sending") {
    if (slot && result.calderaOperationId) {
      await calderaStopEffect(slot, { calderaOperationId: result.calderaOperationId, calderaLinkId: result.calderaLinkId ?? null }).catch(() => null)
      dropCalderaCache(slot)
    }
    const ran = result.dispatchedViaCaldera || effectIsDelivery(effect)
    const message = interrupted ? `${interrupted} The effect was stopped while sending.` : "The effect was stopped while sending."
    if (current?.status === "sending") {
      if (ran) markExerciseEffectFailed(effectId, message)
      else releaseExerciseEffectClaim(effectId, message)
    }
    return { ok: false, status: 409, error: message }
  }

  const sent = sendExerciseEffect(effectId, {
    sentBy,
    calderaOperationId: result.calderaOperationId,
    calderaLinkId: result.calderaLinkId,
  })
  if (result.calderaLinkId) recordEffectCalderaState(effectId, { linkStatus: -3 })
  return { ok: true, effect: getExerciseEffect(sent.id) ?? sent, dispatchedViaCaldera: result.dispatchedViaCaldera }
}

/** Stop an effect. Returns a warning when Caldera did not confirm. */
export async function stopExerciseEffect(
  effect: ExerciseEffect,
  by: string,
  reason: string,
): Promise<{ effect: ExerciseEffect; warning?: string }> {
  // Mark it first, so a send in progress sees the stop and cleans up after itself.
  const killed = killExerciseEffect(effect.id, by, reason)
  const slot = killed.slotId ? getExerciseSlot(killed.slotId) : null
  let warning: string | undefined
  if (slot && killed.calderaOperationId && resolveCalderaTargetForSlot(slot)) {
    const stopped = await calderaStopEffect(slot, killed).catch((err: unknown) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }))
    if (!stopped.ok) {
      logWarn(`[exercise] Caldera did not stop ${killed.calderaOperationId}: ${stopped.error}`)
      warning = `Caldera did not stop the operation: ${stopped.error || "no reason given"}`
    }
    dropCalderaCache(slot)
  }
  return { effect: killed, warning }
}

export async function discardRejectedLink(effect: ExerciseEffect): Promise<void> {
  const slot = effect.slotId ? getExerciseSlot(effect.slotId) : null
  if (!slot || !effect.calderaOperationId || !effect.calderaLinkId || !resolveCalderaTargetForSlot(slot)) return
  const op = await calderaGetSlotOperation(slot, effect.calderaOperationId).catch(() => null)
  if (!op?.ok) return
  const res = await calderaDecideLink(slot, effect.calderaOperationId, effect.calderaLinkId, "discard").catch(() => null)
  if (!res?.ok) logWarn(`[exercise] Caldera did not discard a rejected step: ${res?.error}`)
  dropCalderaCache(slot)
}

function connectedSlots(exerciseId: string): ExerciseSlot[] {
  return listExerciseSlots(exerciseId).filter((slot) => resolveCalderaTargetForSlot(slot))
}

/** Hold every queued Caldera step while the exercise is paused. Returns problems to show. */
export async function holdExerciseCaldera(exerciseId: string, onlySlotId?: string): Promise<string[]> {
  const problems: string[] = []
  for (const slot of connectedSlots(exerciseId)) {
    if (onlySlotId && slot.id !== onlySlotId) continue
    const ops = await calderaListOperations(slot)
    if (!ops.ok || !Array.isArray(ops.data)) {
      problems.push(`${slot.name}: ${ops.error || "could not reach Caldera"}`)
      continue
    }
    for (const op of ops.data) {
      if (!isCalderaOperationActive(op)) continue
      if (op.state !== "paused") {
        const res = await calderaSetOperationState(slot, op.id, "paused")
        if (res.ok) addCalderaHold(exerciseId, { slotId: slot.id, operationId: op.id, linkId: "", kind: "operation" })
        else problems.push(`${slot.name}: ${res.error || "could not pause an operation"}`)
      }
      // Agents still collect queued steps from a paused operation.
      for (const link of op.chain ?? []) {
        if (link.status !== -3 || !isCalderaLinkUncollected(link)) continue
        const res = await calderaDecideLink(slot, op.id, link.id, "hold")
        if (res.ok) {
          addCalderaHold(exerciseId, { slotId: slot.id, operationId: op.id, linkId: link.id, kind: "link" })
        } else if (res.status !== 403) {
          problems.push(`${slot.name}: ${res.error || "could not hold a step"}`)
        }
      }
    }
    dropCalderaCache(slot)
  }
  return problems
}

/** Release held Caldera work, except for teams still held or while red is frozen. */
export async function releaseExerciseCaldera(exerciseId: string): Promise<string[]> {
  const problems: string[] = []
  const exercise = getExerciseRecord(exerciseId)
  if (exercise && effectSendBlock(exercise)) return problems
  const holds = listCalderaHolds(exerciseId).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "operation" ? -1 : 1))
  for (const hold of holds) {
    const slot = getExerciseSlot(hold.slotId)
    if (slot?.heldAt) continue
    if (!slot || !resolveCalderaTargetForSlot(slot)) {
      removeCalderaHold(hold)
      continue
    }
    const res =
      hold.kind === "operation"
        ? await calderaSetOperationState(slot, hold.operationId, "running")
        : await calderaDecideLink(slot, hold.operationId, hold.linkId, "approve")
    // 400, 403, and 404 mean the step or operation ended meanwhile.
    if (res.ok || [400, 403, 404].includes(res.status)) removeCalderaHold(hold)
    else problems.push(`${slot.name}: ${res.error || "could not resume Caldera"}`)
    dropCalderaCache(slot)
  }
  return problems
}

export async function stopExerciseCaldera(exerciseId: string): Promise<string[]> {
  const problems: string[] = []
  clearCalderaHolds(exerciseId)
  for (const slot of connectedSlots(exerciseId)) {
    const res = await calderaKillAllOperations(slot)
    problems.push(...res.errors.map((e) => `${slot.name}: ${e}`))
    dropCalderaCache(slot)
  }
  return problems
}

/** Copy the latest Caldera outcome of each sent effect. */
export function syncCalderaOutcomes(slot: ExerciseSlot, operations: readonly CalderaOperation[]): void {
  const links = new Map<string, CalderaLink>()
  for (const op of operations) for (const link of op.chain ?? []) links.set(link.id, link)
  for (const fx of listExerciseEffects(slot.exerciseId, slot.id)) {
    if (fx.status !== "sent" || !fx.calderaLinkId) continue
    const link = links.get(fx.calderaLinkId)
    if (link && typeof link.status === "number" && link.status !== fx.calderaLinkStatus) {
      recordEffectCalderaState(fx.id, { linkStatus: link.status })
    }
  }
}

const STALE_SEND_MS = 10 * 60_000
/** Operations closed per team in one pass, so a backlog does not hold up upkeep. */
const MAX_CLOSES = 10
const g = globalThis as typeof globalThis & { __luxClosedEffectOps?: Set<string> }
const closedOps = () => (g.__luxClosedEffectOps ??= new Set())

/**
 * Finish the operation LUX opened for an effect once its one step is done. Finished operations
 * fall under the per-team limit, and their results stay readable. The outcome is already stored.
 */
async function closeFinishedEffectOperations(slot: ExerciseSlot, operations: readonly CalderaOperation[]): Promise<void> {
  const closed = closedOps()
  if (closed.size > 5000) closed.clear()
  const byId = new Map(operations.map((op) => [op.id, op]))
  let closes = 0
  for (const fx of listExerciseEffects(slot.exerciseId, slot.id)) {
    const id = fx.calderaOperationId
    const key = `${fx.id}|${id}`
    if (fx.status !== "sent" || !id || !fx.calderaLinkId || closed.has(key)) continue
    if (!calderaLinkOutcome(fx.calderaLinkStatus).done) continue
    const op = byId.get(id)
    const chain = op?.chain ?? []
    const own = op && op.name === effectOperationName(fx) && op.adversary?.adversary_id === "ad-hoc" && chain.length === 1
    if (!op || !own || !isCalderaOperationActive(op)) {
      closed.add(key)
      continue
    }
    // A paused operation belongs to a hold, which releases it first.
    const link = chain[0]!
    // An untrusted agent (-4) can still report, so only a result or a discard ends it.
    if (op.state !== "running" || link.id !== fx.calderaLinkId || (link.status < 0 && link.status !== -2)) continue
    if (closes++ >= MAX_CLOSES) break
    const res = await calderaSetOperationState(slot, id, "finished")
    if (res.ok || /already finished/i.test(res.error ?? "")) closed.add(key)
  }
  if (closes > 0) dropCalderaCache(slot)
}


/** Background upkeep: settle sends a restart interrupted, retry failed releases, follow outcomes, and close finished operations. */
export async function maintainExerciseEffects(exercise: ExerciseRecord): Promise<void> {
  for (const fx of listStaleSendingEffects(exercise.id, STALE_SEND_MS)) {
    const slot = fx.slotId ? getExerciseSlot(fx.slotId) : null
    if (slot && fx.calderaOperationId && resolveCalderaTargetForSlot(slot)) await calderaStopEffect(slot, fx).catch(() => null)
    markExerciseEffectFailed(fx.id, "Sending was interrupted. Check the target before proposing this again.")
  }
  if (exercise.status !== "running" || exercise.redOpsMode !== "caldera") return
  if (listCalderaHolds(exercise.id).length > 0) await releaseExerciseCaldera(exercise.id)
  const waiting = new Set(
    listExerciseEffects(exercise.id)
      .filter((fx) => fx.status === "sent" && fx.calderaLinkId && !closedOps().has(`${fx.id}|${fx.calderaOperationId}`))
      .map((fx) => fx.slotId),
  )
  for (const slot of connectedSlots(exercise.id)) {
    if (!waiting.has(slot.id)) continue
    const ops = await calderaListOperations(slot)
    if (!ops.ok || !Array.isArray(ops.data)) continue
    syncCalderaOutcomes(slot, ops.data)
    await closeFinishedEffectOperations(slot, ops.data)
  }
}
