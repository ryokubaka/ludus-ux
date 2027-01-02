import "server-only"

/**
 * Keeps exercises honest about what exists on Ludus.
 *
 * Ranges and VMs can be deleted outside the exercise module at any time, and Proxmox reuses VMIDs.
 * So nothing an exercise stored about a range is trusted for long: it is compared with Ludus every
 * minute in the background, when someone opens the exercise, and before a VM console or power
 * action. Only a clear "not found" from Ludus removes anything. An outage changes nothing.
 */

import { calderaRequest, invalidateCalderaSlotSnapshotCache, resolveCalderaTargetForSlot } from "@/lib/exercise/caldera-client"
import { readLudusRange, type LudusRangeRead } from "@/lib/exercise/range-read"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import {
  applyLudusRangeToSlot,
  discoverControlRangeCaldera,
  ensureExerciseSlotTestingMode,
  isTestingRetryDue,
  loadSlotConfig,
  markSlotRangeMissing,
  startQueuedDeployIfReady,
  syncSlotVmsFromLudus,
} from "@/lib/exercise/slot-lifecycle"
import {
  getExerciseControlCalderaApiKey,
  getExerciseRecord,
  getExerciseSlot,
  getExerciseVmByProxmoxId,
  listExerciseSlots,
  listExerciseVms,
  updateExerciseSettings,
} from "@/lib/exercise/store"
import type { ControlZoneState, ControlZoneStatus, ExerciseVm } from "@/lib/exercise/types"

const DEFAULT_MAX_AGE_MS = 10_000
const PROVISION_CHECK_MS = 30_000
const DISCOVERY_RETRY_MS = 60_000
/** How long a confirmed VM list may back brokered access. */
const CONFIRMED_MAX_AGE_MS = 2 * 60_000
const KEY_CHECK_MS = 5 * 60_000

interface PresenceState {
  /** Time of the last completed check, per exercise. */
  checkedAt: Map<string, number>
  controlZone: Map<string, ControlZoneStatus>
  inflight: Map<string, Promise<void>>
  provisionCheckedAt: Map<string, number>
  provisionInflight: Set<string>
  /** Last Caldera discovery attempt, per exercise and control range. */
  discoveryAt: Map<string, number>
  /** Last time Ludus confirmed each slot's VMs. */
  confirmedAt: Map<string, number>
  keyCheckedAt: Map<string, number>
  poweredOn?: Map<number, boolean>
}

// Instrumentation and the route handlers are separate bundles, so module state is not shared.
const g = globalThis as typeof globalThis & { __luxExercisePresence?: PresenceState }

function presenceState(): PresenceState {
  g.__luxExercisePresence ??= {
    checkedAt: new Map(),
    controlZone: new Map(),
    inflight: new Map(),
    provisionCheckedAt: new Map(),
    provisionInflight: new Set(),
    discoveryAt: new Map(),
    confirmedAt: new Map(),
    keyCheckedAt: new Map(),
  }
  return g.__luxExercisePresence
}

/** Whether Ludus last saw this VM powered on. Null when unknown. */
export function exerciseVmPoweredOn(proxmoxId: number): boolean | null {
  return presenceState().poweredOn?.get(proxmoxId) ?? null
}

/** Record the expected result of a power action until Ludus is asked again. */
export function noteExerciseVmPower(exerciseId: string, proxmoxId: number, on: boolean): void {
  const state = presenceState()
  ;(state.poweredOn ??= new Map()).set(proxmoxId, on)
  state.checkedAt.delete(exerciseId)
}

/** Forget the last check so the next one reads Ludus again. */
export function invalidateExercisePresence(exerciseId: string): void {
  const state = presenceState()
  state.checkedAt.delete(exerciseId)
  state.controlZone.delete(exerciseId)
}

export function resetExercisePresenceForTests(): void {
  g.__luxExercisePresence = undefined
}

function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? "").trim().toUpperCase() === (b ?? "").trim().toUpperCase()
}

/** Last known state of the exercise's shared Caldera server. */
export function getControlZoneStatus(exerciseId: string): ControlZoneStatus {
  const exercise = getExerciseRecord(exerciseId)
  const rangeId = exercise?.controlRangeId ?? null
  if (!rangeId) {
    return { rangeId: null, state: exercise?.controlCalderaUrl ? "custom" : "none", checkedAt: null }
  }
  const known = presenceState().controlZone.get(exerciseId)
  return known && sameId(known.rangeId, rangeId) ? known : { rangeId, state: "unknown", checkedAt: null }
}

async function refreshSlot(slotId: string, apiKey: string): Promise<void> {
  const before = getExerciseSlot(slotId)
  // Provisioning is followed by `checkProvisioningSlots`.
  if (!before || before.status === "provisioning") return
  const read = await readLudusRange(apiKey, before.rangeId)
  if (read.state === "unknown") return
  const config = read.state === "present" && read.vms.length > 0 ? await loadSlotConfig(apiKey, before.rangeId) : null
  // The slot may have been deleted or redeployed while Ludus answered.
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.status !== before.status || slot.updatedAt !== before.updatedAt) return
  if (read.state === "missing") {
    presenceState().confirmedAt.delete(slotId)
    markSlotRangeMissing(slot)
    return
  }
  // Without the config a new VM could land in the wrong cell, so wait for it.
  if (config === undefined) {
    const known = new Set(listExerciseVms(slot.exerciseId, slot.id).map((vm) => vm.proxmoxId))
    if (read.vms.some((vm) => !known.has(vm.proxmoxId))) return
  }
  const after = applyLudusRangeToSlot(slot, read, { config }).slot
  presenceState().confirmedAt.set(slotId, Date.now())
  const power = (presenceState().poweredOn ??= new Map())
  for (const vm of read.vms) {
    if (vm.poweredOn == null) power.delete(vm.proxmoxId)
    else power.set(vm.proxmoxId, vm.poweredOn)
  }
  if (after.calderaUrl !== slot.calderaUrl) invalidateCalderaSlotSnapshotCache(slotId)
}

function controlZoneStateOf(read: LudusRangeRead): ControlZoneState {
  if (read.state !== "present") return read.state
  const rangeState = String(read.range.rangeState ?? "").toUpperCase()
  if (rangeState === "DEPLOYING" || rangeState === "WAITING") return "deploying"
  const caldera = read.vms.find((vm) => /caldera/i.test(vm.name))
  if (rangeState === "ERROR" || rangeState === "ABORTED") return "failed"
  if (!caldera) {
    if (!read.complete) return "unknown"
    return read.vms.length === 0 ? "not_deployed" : "no_caldera"
  }
  return caldera.poweredOn === false ? "stopped" : "ready"
}

async function refreshControlZone(exerciseId: string, apiKey: string): Promise<void> {
  const state = presenceState()
  const rangeId = getExerciseRecord(exerciseId)?.controlRangeId
  if (!rangeId) {
    state.controlZone.delete(exerciseId)
    return
  }
  const read = await readLudusRange(apiKey, rangeId)
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise || !sameId(exercise.controlRangeId, rangeId)) return
  const zone = controlZoneStateOf(read)
  state.controlZone.set(exerciseId, {
    rangeId,
    state: zone,
    checkedAt: zone === "unknown" ? (state.controlZone.get(exerciseId)?.checkedAt ?? null) : Date.now(),
  })

  const caldera = read.state === "present" ? read.vms.find((vm) => /caldera/i.test(vm.name)) : undefined
  const serverGone = zone === "missing" || zone === "not_deployed" || zone === "no_caldera"
  const serverReplaced =
    caldera !== undefined &&
    exercise.controlCalderaVmProxmoxId != null &&
    exercise.controlCalderaVmProxmoxId !== caldera.proxmoxId
  if (serverGone || serverReplaced) {
    // The URL, key, and VM belonged to a server that no longer exists.
    if (exercise.controlCalderaUrl || exercise.controlCalderaHasApiKey || exercise.controlCalderaVmProxmoxId != null) {
      updateExerciseSettings(exerciseId, {
        controlCalderaUrl: null,
        controlCalderaApiKey: null,
        controlCalderaVmProxmoxId: null,
      })
      invalidateCalderaSlotSnapshotCache(exerciseId)
      console.log(`[exercise] ${exerciseId}: Caldera in ${rangeId} is gone from Ludus; saved connection cleared`)
    }
    state.discoveryAt.delete(`${exerciseId}|${rangeId}`)
  }
  const current = getExerciseRecord(exerciseId)
  if (zone === "ready" && (!current?.controlCalderaUrl || (!current.controlCalderaHasApiKey && current.controlCalderaVmProxmoxId != null))) {
    void discoverCaldera(exerciseId, rangeId, apiKey)
  } else if (zone === "ready" && current?.controlCalderaHasApiKey && current.controlCalderaVmProxmoxId != null) {
    void refreshRejectedKey(exerciseId, rangeId, apiKey)
  }
}

/** A redeployed Control Zone can come back with a new key. Read it again when Caldera rejects the saved one. */
async function refreshRejectedKey(exerciseId: string, rangeId: string, apiKey: string): Promise<void> {
  const state = presenceState()
  if (Date.now() - (state.keyCheckedAt.get(exerciseId) ?? 0) < KEY_CHECK_MS) return
  state.keyCheckedAt.set(exerciseId, Date.now())
  try {
    const slot = listExerciseSlots(exerciseId).find((s) => resolveCalderaTargetForSlot(s)?.source === "control_range")
    if (!slot) return
    const probe = await calderaRequest(slot, "GET", "/api/v2/agents")
    if (probe.status !== 401 && probe.status !== 403) return
    const found = await discoverControlRangeCaldera(rangeId, apiKey)
    const exercise = getExerciseRecord(exerciseId)
    if (!found.calderaApiKey || !exercise || !sameId(exercise.controlRangeId, rangeId)) return
    if (found.calderaApiKey === getExerciseControlCalderaApiKey(exerciseId)) return
    updateExerciseSettings(exerciseId, { controlCalderaApiKey: found.calderaApiKey })
    invalidateCalderaSlotSnapshotCache(exerciseId)
    console.log(`[exercise] ${exerciseId}: read a new Caldera key from ${rangeId}`)
  } catch {
    // Tried again later.
  }
}

/** Reconnect to a Caldera server that appeared in the control range. Reads its key over the guest agent. */
async function discoverCaldera(exerciseId: string, rangeId: string, apiKey: string): Promise<void> {
  const state = presenceState()
  const key = `${exerciseId}|${rangeId}`
  const now = Date.now()
  if (now - (state.discoveryAt.get(key) ?? 0) < DISCOVERY_RETRY_MS) return
  state.discoveryAt.set(key, now)
  const found = await discoverControlRangeCaldera(rangeId, apiKey).catch(() => null)
  const exercise = getExerciseRecord(exerciseId)
  // An admin may have typed a URL or changed the range meanwhile.
  if (!found?.calderaUrl || !exercise || !sameId(exercise.controlRangeId, rangeId)) return
  if (exercise.controlCalderaUrl) {
    if (exercise.controlCalderaHasApiKey || !found.calderaApiKey || exercise.controlCalderaUrl !== found.calderaUrl) return
    updateExerciseSettings(exerciseId, { controlCalderaApiKey: found.calderaApiKey })
    invalidateCalderaSlotSnapshotCache(exerciseId)
    return
  }
  updateExerciseSettings(exerciseId, {
    controlCalderaUrl: found.calderaUrl,
    controlCalderaVmProxmoxId: found.calderaVmProxmoxId,
    ...(found.calderaApiKey ? { controlCalderaApiKey: found.calderaApiKey } : {}),
  })
  invalidateCalderaSlotSnapshotCache(exerciseId)
}

/**
 * Compare an exercise with Ludus and correct what it stored. Concurrent callers share one check.
 * Never rejects: a failed read leaves the exercise as it was.
 */
export function refreshExercisePresence(
  exerciseId: string,
  opts: { fallbackAdminKey?: string; maxAgeMs?: number } = {},
): Promise<void> {
  const state = presenceState()
  const running = state.inflight.get(exerciseId)
  if (running) return running
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  if (Date.now() - (state.checkedAt.get(exerciseId) ?? 0) < maxAgeMs) return Promise.resolve()
  const apiKey = resolveExerciseLudusApiKey(opts.fallbackAdminKey)
  if (!apiKey) return Promise.resolve()

  const work = (async () => {
    const results = await Promise.allSettled([
      refreshControlZone(exerciseId, apiKey),
      ...listExerciseSlots(exerciseId).map((slot) => refreshSlot(slot.id, apiKey)),
    ])
    for (const result of results) {
      if (result.status === "rejected") {
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
        console.warn(`[exercise] could not apply Ludus state to ${exerciseId}: ${reason}`)
      }
    }
    state.checkedAt.set(exerciseId, Date.now())
  })()
    .catch((err: unknown) => {
      console.warn(`[exercise] presence check failed for ${exerciseId}:`, err instanceof Error ? err.message : err)
    })
    .finally(() => {
      state.inflight.delete(exerciseId)
    })
  state.inflight.set(exerciseId, work)
  return work
}

/** Like `refreshExercisePresence`, but a slow Ludus does not hold up the caller. The check keeps running. */
export async function refreshExercisePresenceWithin(
  exerciseId: string,
  budgetMs: number,
  opts: { fallbackAdminKey?: string; maxAgeMs?: number } = {},
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    refreshExercisePresence(exerciseId, opts),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs)
    }),
  ])
  clearTimeout(timer)
}

/** Whether Ludus recently confirmed the VMs stored for this slot. Proxmox reuses VMIDs. */
export function isSlotConfirmedLive(slotId: string): boolean {
  const at = presenceState().confirmedAt.get(slotId)
  return at != null && Date.now() - at < CONFIRMED_MAX_AGE_MS
}

/** Read one slot from Ludus directly, for slots the background check skips. */
async function confirmSlot(slotId: string, apiKey: string): Promise<void> {
  const slot = getExerciseSlot(slotId)
  if (!slot) return
  const read = await readLudusRange(apiKey, slot.rangeId)
  if (read.state !== "present") return
  const live = new Map(read.vms.map((vm) => [vm.proxmoxId, vm.name.toLowerCase()]))
  const stored = listExerciseVms(slot.exerciseId, slot.id)
  if (stored.every((vm) => live.get(vm.proxmoxId) === vm.name.toLowerCase())) {
    presenceState().confirmedAt.set(slotId, Date.now())
  }
}

/** The exercise VM behind a VMID, after checking that the VMID still belongs to it. */
export async function getLiveExerciseVm(proxmoxId: number, fallbackAdminKey?: string): Promise<ExerciseVm | null> {
  const vm = getExerciseVmByProxmoxId(proxmoxId)
  if (!vm) return null
  await refreshExercisePresenceWithin(vm.exerciseId, 4_000, { fallbackAdminKey })
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (apiKey && !isSlotConfirmedLive(vm.slotId) && getExerciseSlot(vm.slotId)?.status === "provisioning") {
    await confirmSlot(vm.slotId, apiKey)
  }
  return getExerciseVmByProxmoxId(proxmoxId)
}

function followSlot(slotId: string, work: () => Promise<unknown>): void {
  const state = presenceState()
  const now = Date.now()
  if (state.provisionInflight.has(slotId)) return
  if (now - (state.provisionCheckedAt.get(slotId) ?? 0) < PROVISION_CHECK_MS) return
  state.provisionInflight.add(slotId)
  state.provisionCheckedAt.set(slotId, now)
  void work()
    .catch((err: unknown) => {
      console.warn(`[exercise] follow-up for slot ${slotId} failed:`, err instanceof Error ? err.message : err)
    })
    .finally(() => {
      state.provisionInflight.delete(slotId)
    })
}

/**
 * Follow slots that are deploying: start queued deploys, sync finished ones and turn on testing
 * mode, and retry testing mode where it failed.
 */
export function checkProvisioningSlots(exerciseId: string, fallbackAdminKey?: string): void {
  for (const slot of listExerciseSlots(exerciseId)) {
    if (slot.deployQueuedAt) followSlot(slot.id, () => startQueuedDeployIfReady(slot, fallbackAdminKey))
    else if (slot.status === "provisioning") {
      followSlot(slot.id, () => syncSlotVmsFromLudus(slot, fallbackAdminKey, { autoEnableTesting: true }))
    } else if (isTestingRetryDue(slot)) followSlot(slot.id, () => ensureExerciseSlotTestingMode(slot, fallbackAdminKey))
  }
}
