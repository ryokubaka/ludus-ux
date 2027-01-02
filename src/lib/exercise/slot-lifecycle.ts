import "server-only"
import { logWarn } from "@/lib/logs/log-safe"

import type { RangeObject, VMObject } from "@/lib/core/types"
import { bustAdminCache } from "@/lib/admin/admin-data"
import { ludusBlueprintApiPath } from "@/lib/ludus/ludus-blueprint-proxy-path"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import {
  ludusSnapshotByNameBody,
  ludusSnapshotCreateBody,
} from "@/lib/ludus/ludus-snapshot-payload"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { setOwnership } from "@/lib/range/range-ownership-store"
import { substituteRangeIdInConfig } from "@/lib/templates/range-config-templates"
import { startHotcloneDeploy } from "@/lib/hotclone/deploy-service"
import { getRange, rangeExists } from "@/lib/hotclone/ludus-range"
import { readLudusRange, type PresentLudusRange } from "@/lib/exercise/range-read"
import { getJob } from "@/lib/hotclone/store"
import { isTerminalJobStatus } from "@/lib/hotclone/job-stream-parse"
import { resolveExerciseLudusApiKey, resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { calderaKillAllOperations, invalidateCalderaSlotSnapshotCache, resolveCalderaTargetForSlot } from "@/lib/exercise/caldera-client"
import { readCalderaKeyFromGuest } from "@/lib/exercise/caldera-key"
import { assertExerciseHotcloneAllowed } from "@/lib/exercise/hotclone-support"
import { noteRangeEmulation } from "@/lib/exercise/capabilities"
import { checkCloneSource } from "@/lib/exercise/platform/clone-source"
import { deployStaggerHold } from "@/lib/exercise/platform/deploy-stagger"
import { manifestVmFor } from "@/lib/exercise/platform/manifest"
import { cachedControlManifest } from "@/lib/exercise/platform/manifest-cache"
import { loadControlManifest, loadManifest } from "@/lib/exercise/platform/manifest-source"
import { expandAnalystSeats } from "@/lib/exercise/platform/range-config"
import {
  admitTeamToControlZone,
  assertPostCloneDone,
  getSlotPlan,
  postCloneOutstanding,
  recordDeployStart,
  setPostClone,
  setSlotAnalystSeats,
  startPostClone,
} from "@/lib/exercise/platform/slot-plans"
import { parseRangeVmConfig, type RangeVmConfig } from "@/lib/exercise/vm-config"
import { startRangeDeploy } from "@/lib/range/range-deploy"
import {
  archiveSlotEffects,
  getExerciseRecord,
  getSlotTestingRetry,
  listManuallyMappedVmIds,
  setSlotTestingRetry,
  getExerciseSlot,
  getExerciseSlotByRangeId,
  listExerciseVms,
  listUnmappedExerciseVms,
  removeExerciseVm,
  updateExerciseSlot,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import {
  extractPrivateIpv4FromUrl,
  hasControlZonePlaceholder,
  patchSlotBlueprintYamlForExercise,
  resolveControlCalderaUrl,
} from "@/lib/exercise/slot-blueprint-patch"
import type { ExerciseRedOpsMode, ExerciseSlot, ExerciseVm, ExerciseVmCell, ExerciseVmOs, ExerciseVmZone } from "@/lib/exercise/types"
import { proxmoxVmPowerAction } from "@/lib/proxmox/proxmox-guest-agent"
import { runTestingStartEfiEnrollPreflight } from "@/lib/proxmox/proxmox-testing-stop-preflight"
import { ensureHubModeForPowerOn } from "@/lib/sdn/range-vnet-control"

export const DEPLOY_FAILED_MESSAGE = "Ludus reports the range deploy failed."
export const DEPLOY_ABORTED_MESSAGE = "The range deploy was aborted on Ludus."
const TESTING_ERROR_PREFIX = "Testing mode: "
const TESTING_RETRY_BASE_MS = 60_000
const TESTING_RETRY_MAX_MS = 30 * 60_000
/** Longer than the slowest reset: stopping Caldera plus a two-minute rollback. */
export const STALE_RESET_MS = 10 * 60_000
/** Role of a VM the range config gives no cell. It stays with control until an admin assigns it. */
export const UNASSIGNED_ROLE = "unassigned"

export interface ClassifiedVm {
  cell: ExerciseVmCell
  zone: ExerciseVmZone
  os: ExerciseVmOs
  roleTag: string | null
  vlan: number | null
}

/**
 * Classify a Ludus VM into cell (`blue` | `red` | `control`), zone (`red` | `it` | `soc` | `ot` | `inet`),
 * OS, and role tag using VLAN octet (10.X.<vlan>.<host>) and naming conventions from
 * `ludus-source-meow/training-range`.
 */
export function classifyLudusVmForExercise(vm: {
  name?: string
  ip?: string
  os?: string
}): ClassifiedVm {
  const name = (vm.name || "").toLowerCase()
  const ip = (vm.ip || "").trim()
  let vlan: number | null = null
  const ipParts = ip.split(".")
  if (ipParts.length === 4) {
    const oct = Number(ipParts[2])
    if (Number.isInteger(oct) && oct >= 0 && oct <= 255) vlan = oct
  }

  const isRedirector =
    /-(cdn|redirector)\d*\b/.test(name) ||
    /\b(cdn-edge|cdn|redirector)\b/.test(name)
  const isControlInfra =
    !isRedirector &&
    (vlan === 50 ||
      /-(inet|hollownet|fakeinet)\b/.test(name) ||
      /\b(hollownet|fakeinet)\b/.test(name))
  const isRedByName = /\b(kali|caldera|red|adaptix|sliver|c2)\b/.test(name) || /-(kali|caldera|red)\d*/.test(name)
  const cell: ExerciseVmCell = isRedirector
    ? "red"
    : isControlInfra
      ? "control"
      : vlan === 99 || isRedByName
        ? "red"
        : "blue"

  let zone: ExerciseVmZone = "it"
  if (isRedirector) zone = "inet"
  else if (cell === "control" || vlan === 50) zone = "inet"
  else if (cell === "red" || vlan === 99) zone = "red"
  else if (vlan === 20 || /(-so\b|-so\d|securityonion)/.test(name)) zone = "soc"
  else if (vlan === 40 || /-(hmi|plc|sim|scada|ot)\b/.test(name)) zone = "ot"
  else zone = "it"

  const rawOs = (vm.os || "").toLowerCase()
  let os: ExerciseVmOs = "unknown"
  if (rawOs.includes("win")) os = "windows"
  else if (rawOs.includes("linux") || rawOs.includes("debian") || rawOs.includes("ubuntu") || rawOs.includes("kali")) {
    os = "linux"
  } else if (/-(dc\d*|ws\d*|win\d*|analyst\d*)\b/.test(name) && !rawOs.includes("linux")) {
    os = "windows"
  } else if (/-(kali\d*|caldera|so\d*|velo|openvas|hmi|plc|sim|target\d*|inet|hollownet|cdn\d*|redirector\d*)\b/.test(name)) {
    os = "linux"
  }

  let roleTag: string | null = null
  if (isRedirector) roleTag = "redirector"
  else if (/-(inet|hollownet|fakeinet)\b|\bhollownet\b/.test(name)) roleTag = "inet"
  else if (/caldera/.test(name)) roleTag = "caldera"
  else if (/kali/.test(name)) roleTag = "kali"
  else if (/-dc\d*/.test(name)) roleTag = "dc"
  else if (/-analyst\d*/.test(name)) roleTag = "analyst"
  else if (/-ws\d*/.test(name)) roleTag = "workstation"
  else if (/-so\d*\b|securityonion/.test(name)) roleTag = "so"
  else if (/velo/.test(name)) roleTag = "velociraptor"
  else if (/openvas/.test(name)) roleTag = "openvas"
  else if (/-hmi\b/.test(name)) roleTag = "hmi"
  else if (/-plc\b/.test(name)) roleTag = "plc"
  else if (/-sim\b/.test(name)) roleTag = "sim"
  else if (/-target\d*\b/.test(name)) roleTag = "target"

  return { cell, zone, os, roleTag, vlan }
}

/** Classify from the range config where it says something, and from the name and address otherwise. */
export function classifyConfiguredVm(
  vm: { name: string; ip?: string | null; os?: string },
  config: RangeVmConfig | null | undefined,
): ClassifiedVm & { hostname: string | null } {
  const configured = config?.vms.get(vm.name.toLowerCase())
  const ip = vm.ip || (configured?.vlan != null ? `10.0.${configured.vlan}.0` : undefined)
  const guess = classifyLudusVmForExercise({ name: vm.name, ip, os: vm.os })
  const os = configured && configured.os !== "unknown" ? configured.os : guess.os
  const hostname = configured?.hostname ?? null
  if (config?.marksCells && !configured?.cell) {
    return { cell: "control", zone: configured?.zone ?? guess.zone, os, roleTag: UNASSIGNED_ROLE, vlan: guess.vlan, hostname }
  }
  if (!configured) return { ...guess, hostname }
  const cell = configured.cell ?? guess.cell
  return {
    cell,
    zone: configured.zone ?? (cell === guess.cell ? guess.zone : cell === "red" ? "red" : cell === "control" ? "inet" : "it"),
    os,
    roleTag: configured.roleTag ?? guess.roleTag,
    vlan: configured.vlan ?? guess.vlan,
    hostname,
  }
}

function configText(data: unknown): string {
  if (typeof data === "string") return data
  const result = (data as { result?: unknown } | null | undefined)?.result
  return typeof result === "string" ? result : ""
}

export async function readRangeConfig(apiKey: string, rangeId: string): Promise<{ yaml: string; error: string | null; status: number }> {
  const res = await ludusRequest<unknown>(`/range/config?rangeID=${encodeURIComponent(rangeId)}`, { apiKey, timeout: 30_000 }).catch(
    (err: unknown) => ({ data: undefined, status: 0, error: err instanceof Error ? err.message : String(err) }),
  )
  return { yaml: res.error ? "" : configText(res.data), error: res.error || null, status: res.status }
}

const CONFIG_TTL_MS = 10 * 60_000
const CONFIG_RETRY_MS = 60_000
const configCache = new Map<string, { at: number; ttl: number; config: RangeVmConfig | null }>()

export function forgetSlotConfig(rangeId?: string): void {
  if (rangeId) configCache.delete(rangeId)
  else configCache.clear()
}

/** The slot's parsed range config. `undefined` when Ludus could not be asked. */
export async function loadSlotConfig(apiKey: string, rangeId: string, fresh = false): Promise<RangeVmConfig | null | undefined> {
  const hit = configCache.get(rangeId)
  if (!fresh && hit && Date.now() - hit.at < hit.ttl) return hit.config
  const read = await readRangeConfig(apiKey, rangeId)
  if (read.error && (read.status === 0 || read.status >= 500)) return hit ? hit.config : undefined
  const config = read.yaml ? parseRangeVmConfig(read.yaml, rangeId) : null
  if (config) noteRangeEmulation(rangeId, read.yaml)
  const owner = config ? getExerciseSlotByRangeId(rangeId) : null
  const manifest = owner ? (await loadManifest(owner.blueprintId, apiKey)).manifest : null
  if (config && manifest?.kind === "team_range") {
    for (const [name, vm] of config.vms) {
      const entry = manifestVmFor(manifest, rangeId, name)
      // The config's own groups win, since an admin may have edited them.
      if (entry) Object.assign(vm, { roleTag: entry.role, cell: vm.cell ?? entry.cell, zone: vm.zone ?? entry.zone, os: vm.os === "unknown" ? entry.os : vm.os })
    }
  }
  if (configCache.size > 500) configCache.clear()
  configCache.set(rangeId, { at: Date.now(), ttl: config ? CONFIG_TTL_MS : CONFIG_RETRY_MS, config })
  return config
}

export async function resolveExerciseControlCalderaTarget(
  exerciseId: string,
  apiKey: string,
): Promise<{
  redOpsMode: ExerciseRedOpsMode
  controlCalderaUrl: string | null
  controlRangeNumber: number | null
}> {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) {
    return { redOpsMode: "caldera", controlCalderaUrl: null, controlRangeNumber: null }
  }
  let controlRangeNumber: number | null = null
  let controlCalderaUrl = exercise.controlCalderaUrl
  if (!resolveControlCalderaUrl({ controlCalderaUrl }) && exercise.controlRangeId) {
    try {
      const ctrlRange = await getRange(apiKey, exercise.controlRangeId)
      if (typeof ctrlRange.rangeNumber === "number" && ctrlRange.rangeNumber > 0) {
        controlRangeNumber = ctrlRange.rangeNumber
      }
      const rawVms: VMObject[] = Array.isArray(ctrlRange.VMs)
        ? ctrlRange.VMs
        : Array.isArray(ctrlRange.vms)
          ? ctrlRange.vms
          : []
      const calVm = rawVms.find((v) => /caldera/i.test((v.name || v.vmName || "").trim()))
      if (calVm?.ip && calVm.ip.trim() && calVm.ip.trim().toLowerCase() !== "null") {
        controlCalderaUrl = `http://${calVm.ip.trim()}:8888`
      }
    } catch {
      // Best-effort lookup; caller checks unresolvedControlPlaceholder
    }
  }
  return {
    redOpsMode: exercise.redOpsMode,
    controlCalderaUrl: resolveControlCalderaUrl({ controlCalderaUrl, controlRangeNumber }),
    controlRangeNumber,
  }
}

async function allowControlZoneCalderaInTestingMode(
  slot: ExerciseSlot,
  apiKey: string,
): Promise<string | null> {
  const target = await resolveExerciseControlCalderaTarget(slot.exerciseId, apiKey)
  if (target.redOpsMode !== "caldera") return null
  const calderaIp = extractPrivateIpv4FromUrl(target.controlCalderaUrl)
  if (!calderaIp) return null
  const res = await ludusRequest(`/testing/allow?rangeID=${encodeURIComponent(slot.rangeId)}`, {
    method: "POST",
    apiKey,
    body: { ips: [calderaIp] },
    timeout: 30_000,
  }).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
  return res.error ? `could not allow the Caldera server ${calderaIp} through the firewall (${res.error}).` : null
}

type TestingResult = { ok: boolean; testingEnabled: boolean; alreadyEnabled: boolean; error?: string }

export function isTestingRetryDue(slot: ExerciseSlot, now = Date.now()): boolean {
  if (slot.status !== "ready" && slot.status !== "running") return false
  const { retryAt } = getSlotTestingRetry(slot.id)
  return retryAt != null && retryAt <= now
}

/**
 * Ensure a deployed Blue exercise slot range is placed into Ludus testing mode
 * (`PUT /testing/start`, blocking external Internet for all VMs with `testing.block_internet: true`).
 * A failure is kept on the team and retried with growing delays.
 */
export async function ensureExerciseSlotTestingMode(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  opts?: { currentRange?: RangeObject },
): Promise<TestingResult> {
  if (postCloneOutstanding(slot.id)) {
    return { ok: false, testingEnabled: slot.testingEnabled, alreadyEnabled: false, error: "Testing mode starts after the post-clone setup finishes." }
  }
  const result = await startTestingMode(slot, fallbackAdminKey, opts).catch(
    (err: unknown): TestingResult => ({
      ok: false,
      testingEnabled: slot.testingEnabled,
      alreadyEnabled: false,
      error: err instanceof Error ? err.message : String(err),
    }),
  )
  const current = getExerciseSlot(slot.id)
  if (!current) return result
  if (result.ok) {
    setSlotTestingRetry(slot.id, 0, null)
    if (current.lastError?.startsWith(TESTING_ERROR_PREFIX)) updateExerciseSlot(slot.id, { lastError: null })
  } else {
    const attempts = getSlotTestingRetry(slot.id).attempts + 1
    const delay = Math.min(TESTING_RETRY_MAX_MS, TESTING_RETRY_BASE_MS * 2 ** (attempts - 1))
    setSlotTestingRetry(slot.id, attempts, Date.now() + delay)
    const minutes = Math.round(delay / 60_000)
    updateExerciseSlot(slot.id, {
      lastError: `${TESTING_ERROR_PREFIX}${(result.error || "could not start.").slice(0, 400)} LUX retries in ${minutes} min.`,
    })
  }
  return result
}

async function startTestingMode(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  opts?: { currentRange?: RangeObject },
): Promise<TestingResult> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    return {
      ok: false,
      testingEnabled: slot.testingEnabled,
      alreadyEnabled: false,
      error: "No service or admin Ludus API key is configured to enable testing mode.",
    }
  }

  const now = Date.now()
  let range = opts?.currentRange
  if (!range) {
    try {
      range = await getRange(apiKey, slot.rangeId)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, testingEnabled: slot.testingEnabled, alreadyEnabled: false, error: message }
    }
  }

  if (range.testingEnabled === true) {
    updateExerciseSlot(slot.id, { testingEnabled: true, testingCheckedAt: now })
    const allowError = await allowControlZoneCalderaInTestingMode(slot, apiKey)
    if (allowError) return { ok: false, testingEnabled: true, alreadyEnabled: true, error: allowError }
    return { ok: true, testingEnabled: true, alreadyEnabled: true }
  }

  const rangeState = String(range.rangeState ?? "").toUpperCase()
  if (rangeState && rangeState !== "SUCCESS") {
    return {
      ok: false,
      testingEnabled: false,
      alreadyEnabled: false,
      error: `Range ${slot.rangeId} is in state ${rangeState}; testing mode can only start after deploy succeeds.`,
    }
  }

  // Enroll UEFI 2023 certificates when needed so Proxmox testing snapshots succeed cleanly.
  try {
    const efi = await runTestingStartEfiEnrollPreflight({ rangeId: slot.rangeId, apiKey })
    if (efi.fatal) {
      const detail = efi.errors.join("; ") || efi.skippedReason || "UEFI certificate enrollment failed"
      return { ok: false, testingEnabled: false, alreadyEnabled: false, error: detail }
    }
  } catch {
    // Non-fatal in environments without Proxmox SSH/UEFI guests
  }

  const res = await ludusRequest(`/testing/start?rangeID=${encodeURIComponent(slot.rangeId)}`, {
    method: "PUT",
    apiKey,
    timeout: 5 * 60_000,
  })
  if (res.error && res.status !== 200 && res.status !== 201 && res.status !== 204) {
    return {
      ok: false,
      testingEnabled: false,
      alreadyEnabled: false,
      error: res.error || `Ludus returned HTTP ${res.status}`,
    }
  }

  const allowError = await allowControlZoneCalderaInTestingMode(slot, apiKey)
  updateExerciseSlot(slot.id, { testingEnabled: true, testingCheckedAt: Date.now() })
  if (allowError) return { ok: false, testingEnabled: true, alreadyEnabled: false, error: allowError }
  return { ok: true, testingEnabled: true, alreadyEnabled: false }
}

export interface SlotSyncResult {
  synced: ExerciseVm[]
  rangeNumber: number | null
  /** The range does not exist on Ludus. */
  missing: boolean
  calderaDetected: boolean
  testingEnabled: boolean
  testingAutoStarted: boolean
  testingError?: string
}

/** A range LUX just asked Ludus to create may not be in its database yet. */
const PROVISION_GRACE_MS = 5 * 60_000

function calderaUrlForIp(ip: string): string {
  return `http://${ip}:8888`
}

/**
 * Record that a slot's range no longer exists on Ludus: its VMs, testing mode, clean snapshot,
 * and the Caldera connection that ran inside it are gone with it.
 * Returns null while a deploy that LUX started may still be creating the range.
 */
export function markSlotRangeMissing(slot: ExerciseSlot, now = Date.now()): ExerciseSlot | null {
  const job = slot.hotcloneJobId ? getJob(slot.hotcloneJobId) : null
  if (slot.status === "provisioning") {
    if (job && !isTerminalJobStatus(job.status)) return null
    if (!job && now - slot.updatedAt < PROVISION_GRACE_MS) return null
  }
  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const deployFailed = slot.status === "provisioning" && !!job && job.status !== "succeeded"
  // A slot that never had a range is simply waiting for its first deploy.
  const wasDeployed = vms.length > 0 || slot.testingEnabled || slot.rangeNumber != null
  if (postCloneOutstanding(slot.id)) setPostClone(slot.id, null, null, null)
  // The range was never created. Keep the error that says why.
  if (slot.status === "error" && !wasDeployed) return slot
  const status = deployFailed ? "error" : "not_deployed"
  const lastError = deployFailed
    ? (job?.error || "Hot Clone deploy did not succeed.").slice(0, 500)
    : wasDeployed
      ? `Range ${slot.rangeId} was deleted on Ludus.`
      : slot.status === "not_deployed"
        ? slot.lastError
        : null
  const clearCaldera = slot.calderaVmProxmoxId != null
  if (
    slot.status === status &&
    slot.lastError === lastError &&
    vms.length === 0 &&
    slot.rangeNumber == null &&
    !slot.testingEnabled &&
    !clearCaldera
  ) {
    return slot
  }
  for (const vm of vms) removeExerciseVm(slot.exerciseId, vm.proxmoxId, "gone")
  setSlotTestingRetry(slot.id, 0, null)
  forgetSlotConfig(slot.rangeId)
  return updateExerciseSlot(slot.id, {
    status,
    lastError,
    rangeNumber: null,
    hotcloneJobId: null,
    testingEnabled: false,
    testingCheckedAt: now,
    cleanSnapshotAt: null,
    ...(clearCaldera ? { calderaUrl: null, calderaApiKey: null, calderaVmProxmoxId: null } : {}),
  })
}

/**
 * Make a slot match the range Ludus reports: add and update VMs, mark VMs that left the range as
 * removed, and follow deploy state, testing mode, and the slot's own Caldera VM.
 * Nothing is removed while Ludus returns fewer VMs than it says the range has.
 *
 * `manual` is an admin pressing Sync: it re-adds VMs an admin had unmapped and re-derives every
 * mapping an admin did not set by hand.
 */
export function applyLudusRangeToSlot(
  slot: ExerciseSlot,
  read: PresentLudusRange,
  opts?: { manual?: boolean; config?: RangeVmConfig | null },
): { slot: ExerciseSlot; synced: ExerciseVm[]; calderaVm: ExerciseVm | null; transitionedToReady: boolean } {
  const { range } = read
  const now = Date.now()
  const rangeState = String(range.rangeState ?? "").toUpperCase()
  const existing = new Map(listExerciseVms(slot.exerciseId, slot.id).map((vm) => [vm.proxmoxId, vm]))
  const unmapped = opts?.manual
    ? new Set<string>()
    : new Set(listUnmappedExerciseVms(slot.id).map((vm) => `${vm.proxmoxId}|${vm.name.toLowerCase()}`))

  const manualIds = listManuallyMappedVmIds(slot.id)
  const synced: ExerciseVm[] = []
  const liveIds = new Set<number>()
  let calderaVm: ExerciseVm | null = null
  for (const raw of read.vms) {
    liveIds.add(raw.proxmoxId)
    if (unmapped.has(`${raw.proxmoxId}|${raw.name.toLowerCase()}`)) continue
    const info = classifyConfiguredVm(raw, opts?.config)
    const known = existing.get(raw.proxmoxId)
    const sameVm = known && known.name.toLowerCase() === raw.name.toLowerCase()
    const byHand = !!sameVm && manualIds.has(raw.proxmoxId)
    // An automatic mapping is derived again when better facts arrive: a first address or the config.
    const learned = !!sameVm && !byHand && ((!known.ip && !!raw.ip) || (!known.hostname && !!info.hostname))
    let saved: ExerciseVm
    if (sameVm && (byHand || (!opts?.manual && !learned))) {
      // A powered-off VM reports no IP.
      const ip = raw.ip ?? known.ip
      const hostname = info.hostname ?? known.hostname ?? null
      saved =
        ip === known.ip && raw.name === known.name && hostname === (known.hostname ?? null)
          ? known
          : upsertExerciseVm({
              ...known,
              name: raw.name,
              ip,
              hostname,
              vlan: info.vlan ?? known.vlan,
              manualMapping: byHand,
              allowReclaimRecycledVm: true,
            })
    } else {
      saved = upsertExerciseVm({
        exerciseId: slot.exerciseId,
        slotId: slot.id,
        proxmoxId: raw.proxmoxId,
        ludusId: raw.ludusId,
        name: raw.name,
        ip: raw.ip ?? (sameVm ? known.ip : null),
        vlan: info.vlan ?? (sameVm ? known.vlan : null),
        os: info.os === "unknown" && sameVm ? known.os : info.os,
        zone: info.zone,
        roleTag: info.roleTag,
        cell: info.cell,
        hostname: info.hostname ?? (sameVm ? known.hostname : null),
        allowReclaimRecycledVm: true,
      })
    }
    synced.push(saved)
    if (info.roleTag === "caldera" || saved.roleTag === "caldera") calderaVm = saved
  }
  if (read.complete) {
    for (const vm of existing.values()) {
      if (!liveIds.has(vm.proxmoxId)) removeExerciseVm(slot.exerciseId, vm.proxmoxId, "gone")
    }
  }

  const patch: NonNullable<Parameters<typeof updateExerciseSlot>[1]> = {}
  const rangeNumber =
    typeof range.rangeNumber === "number" && range.rangeNumber > 0 ? range.rangeNumber : slot.rangeNumber
  if (rangeNumber !== slot.rangeNumber) patch.rangeNumber = rangeNumber
  const testingEnabled = range.testingEnabled === true
  if (testingEnabled !== slot.testingEnabled) patch.testingEnabled = testingEnabled

  const job = slot.hotcloneJobId ? getJob(slot.hotcloneJobId) : null
  const hotcloneFailed = !!job && isTerminalJobStatus(job.status) && job.status !== "succeeded"
  const deploying = rangeState === "DEPLOYING" || rangeState === "WAITING"
  const empty = read.complete && read.vms.length === 0
  let transitionedToReady = false

  const deployFailed = rangeState === "ERROR" || rangeState === "ABORTED"
  const failure = rangeState === "ABORTED" ? DEPLOY_ABORTED_MESSAGE : DEPLOY_FAILED_MESSAGE

  if (slot.status === "provisioning") {
    if (slot.deployQueuedAt) {
      // Waiting for the Control Zone or a free deploy place. Ludus has not been asked to deploy yet.
    } else if (hotcloneFailed) {
      setPostClone(slot.id, null, null, null)
      patch.status = "error"
      patch.lastError = (job.error || "Hot Clone deploy did not succeed.").slice(0, 500)
    } else if (postCloneOutstanding(slot.id)) {
      // The post-clone job owns the status until it ends.
    } else if (rangeState === "SUCCESS" && (!job || job.status === "succeeded")) {
      patch.status = "ready"
      patch.lastError = null
      transitionedToReady = true
    } else if (deployFailed) {
      patch.status = "error"
      patch.lastError = failure
    }
  } else if (slot.status === "resetting") {
    if (now - slot.updatedAt > STALE_RESET_MS) {
      patch.status = "error"
      patch.lastError = "The reset was interrupted. Check the VMs and reset again."
    }
  } else {
    if (empty && !deploying) {
      const keepError = deployFailed && slot.status === "error"
      if (!keepError && slot.status !== "not_deployed") {
        patch.status = "not_deployed"
        patch.lastError = existing.size > 0 ? `The VMs in ${slot.rangeId} were deleted on Ludus.` : null
      }
      if (slot.cleanSnapshotAt != null) patch.cleanSnapshotAt = null
    } else if (slot.status === "not_deployed") {
      if (deploying) patch.status = "provisioning"
      else if (deployFailed) {
        patch.status = "error"
        patch.lastError = failure
      } else if (read.vms.length > 0) patch.status = "ready"
      if (patch.status && patch.status !== "error") patch.lastError = null
    } else if (
      slot.status === "error" &&
      (slot.lastError === DEPLOY_FAILED_MESSAGE || slot.lastError === DEPLOY_ABORTED_MESSAGE) &&
      rangeState === "SUCCESS"
    ) {
      patch.status = "ready"
      patch.lastError = null
    }
  }

  const previousCaldera = slot.calderaVmProxmoxId != null ? existing.get(slot.calderaVmProxmoxId) : undefined
  const calderaGone =
    read.complete && slot.calderaVmProxmoxId != null && !liveIds.has(slot.calderaVmProxmoxId)
  if (calderaVm && (calderaGone || slot.calderaVmProxmoxId == null)) {
    patch.calderaVmProxmoxId = calderaVm.proxmoxId
    if (calderaGone) patch.calderaApiKey = null
    if (calderaVm.ip && (calderaGone || !slot.calderaUrl)) patch.calderaUrl = calderaUrlForIp(calderaVm.ip)
  } else if (calderaGone) {
    patch.calderaUrl = null
    patch.calderaApiKey = null
    patch.calderaVmProxmoxId = null
  } else if (calderaVm?.ip) {
    const movedWithVm = previousCaldera?.ip && slot.calderaUrl === calderaUrlForIp(previousCaldera.ip)
    const url = calderaUrlForIp(calderaVm.ip)
    if ((!slot.calderaUrl || movedWithVm) && slot.calderaUrl !== url) patch.calderaUrl = url
  }

  const changed = Object.keys(patch).length > 0
  const updated = changed || opts?.manual ? updateExerciseSlot(slot.id, { ...patch, testingCheckedAt: now }) : slot
  return { slot: updated, synced, calderaVm, transitionedToReady }
}

/**
 * Read a slot's range from Ludus and apply it (see `applyLudusRangeToSlot`).
 * A provisioning slot whose deploy just finished is placed into Ludus testing mode (no external
 * Internet). A range that is not on Ludus is recorded as not deployed rather than thrown.
 */
export async function syncSlotVmsFromLudus(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  opts?: { autoEnableTesting?: boolean; manual?: boolean },
): Promise<SlotSyncResult> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    throw new Error("No service or admin Ludus API key is configured to read exercise ranges.")
  }

  const read = await readLudusRange(apiKey, slot.rangeId)
  if (read.state === "unknown") throw new Error(read.error)
  const config = read.state === "present" && read.vms.length > 0 ? await loadSlotConfig(apiKey, slot.rangeId, opts?.manual) : null
  const current = getExerciseSlot(slot.id)
  if (!current) throw new Error("Slot not found.")
  if (read.state === "missing") {
    if (current.deployQueuedAt) {
      return { synced: [], rangeNumber: null, missing: false, calderaDetected: false, testingEnabled: false, testingAutoStarted: false }
    }
    const marked = markSlotRangeMissing(current)
    return {
      synced: [],
      rangeNumber: null,
      missing: marked !== null,
      calderaDetected: false,
      testingEnabled: false,
      testingAutoStarted: false,
    }
  }

  const applied = applyLudusRangeToSlot(current, read, { manual: opts?.manual, config })
  if (applied.slot.status === "provisioning" && applied.slot.hotcloneJobId && getSlotPlan(slot.id).postClone === "pending") {
    if (getJob(applied.slot.hotcloneJobId)?.status === "succeeded") startPostClone(slot.id, apiKey)
  }
  let testingEnabled = read.range.testingEnabled === true
  let testingAutoStarted = false
  let testingError: string | undefined
  const deployed = String(read.range.rangeState ?? "").toUpperCase() === "SUCCESS" && applied.slot.status === "ready"
  if (
    deployed &&
    ((!testingEnabled && (applied.transitionedToReady || opts?.autoEnableTesting === true)) || isTestingRetryDue(applied.slot))
  ) {
    const testingRes = await ensureExerciseSlotTestingMode(applied.slot, apiKey, { currentRange: read.range })
    testingEnabled = testingRes.testingEnabled
    testingAutoStarted = testingRes.ok && !testingRes.alreadyEnabled
    if (!testingRes.ok && testingRes.error) testingError = testingRes.error
  }

  return {
    synced: applied.synced,
    rangeNumber: applied.slot.rangeNumber,
    missing: false,
    calderaDetected: !!applied.calderaVm,
    testingEnabled,
    testingAutoStarted,
    ...(testingError ? { testingError } : {}),
  }
}

/**
 * Discover a Caldera server VM inside a dedicated shared Control Zone Ludus range
 * (`training-control-zone`) and attempt to read its red API key via Proxmox guest-agent.
 */
export async function discoverControlRangeCaldera(
  rangeId: string,
  fallbackAdminKey?: string,
): Promise<{
  found: boolean
  calderaUrl: string | null
  calderaVmProxmoxId: number | null
  calderaApiKey: string | null
  vmName: string | null
}> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    throw new Error("No service or admin Ludus API key is configured to inspect the control range.")
  }
  const range: RangeObject = await getRange(apiKey, rangeId.trim())
  const rawVms: VMObject[] = Array.isArray(range.VMs)
    ? range.VMs
    : Array.isArray(range.vms)
      ? range.vms
      : []

  let calderaVm: { name: string; proxmoxId: number; ip: string | null } | null = null
  const contract = (cachedControlManifest() ?? (await loadControlManifest(undefined, apiKey)))?.controlCaldera
  const contractName = contract ? `${rangeId.trim()}-${contract.vm}`.toLowerCase() : ""
  for (const raw of rawVms) {
    const ext = raw as VMObject & { vmid?: number }
    const name = (raw.name || raw.vmName || "").trim()
    if (!name || isLudusRangeRouterVmName(name)) continue
    const proxmoxId = Number(raw.proxmoxID ?? ext.vmid)
    if (!Number.isInteger(proxmoxId) || proxmoxId <= 0) continue
    if (/caldera/i.test(name) || name.toLowerCase() === contractName) {
      const rawIp =
        typeof raw.ip === "string" && raw.ip.trim() && raw.ip.trim().toLowerCase() !== "null"
          ? raw.ip.trim()
          : null
      calderaVm = { name, proxmoxId, ip: rawIp }
      break
    }
  }
  if (!calderaVm) {
    return { found: false, calderaUrl: null, calderaVmProxmoxId: null, calderaApiKey: null, vmName: null }
  }

  // A missing key is not fatal: an admin can still enter it.
  const calderaApiKey = await readCalderaKeyFromGuest(calderaVm.proxmoxId, rangeId)

  return {
    found: true,
    calderaUrl: calderaVm.ip ? `http://${calderaVm.ip}:${contract?.port ?? 8888}` : null,
    calderaVmProxmoxId: calderaVm.proxmoxId,
    calderaApiKey,
    vmName: calderaVm.name,
  }
}

/** Whether the shared Control Zone can accept agents from a team range deployed now. */
export async function controlZoneAcceptsAgents(exerciseId: string, apiKey: string): Promise<boolean> {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise?.controlRangeId) return !!resolveControlCalderaUrl({ controlCalderaUrl: exercise?.controlCalderaUrl })
  const read = await readLudusRange(apiKey, exercise.controlRangeId)
  if (read.state !== "present") return false
  const state = String(read.range.rangeState ?? "").toUpperCase()
  if (state && state !== "SUCCESS") return false
  const caldera = read.vms.find((vm) => /caldera/i.test(vm.name))
  return !!caldera && caldera.poweredOn !== false
}

async function blueprintNeedsControlZone(slot: ExerciseSlot, apiKey: string): Promise<boolean> {
  if (slot.hotcloneSourceId) {
    if (getExerciseRecord(slot.exerciseId)?.redOpsMode !== "caldera") return false
    const { manifest } = await checkCloneSource(slot.hotcloneSourceId, apiKey)
    return !!manifest?.vms.some((vm) => vm.calderaAgent)
  }
  if (!slot.blueprintId || getExerciseRecord(slot.exerciseId)?.redOpsMode !== "caldera") return false
  const res = await ludusRequest<unknown>(ludusBlueprintApiPath(slot.blueprintId, "config"), { apiKey, timeout: 30_000 }).catch(() => null)
  return !!res && !res.error && hasControlZonePlaceholder(configText(res.data))
}

function queueDeploy(slot: ExerciseSlot, created: boolean) {
  const queued = updateExerciseSlot(slot.id, {
    status: "provisioning",
    hotcloneJobId: null,
    lastError: null,
    deployQueuedAt: slot.deployQueuedAt ?? Date.now(),
  })
  return { slot: queued, created, blueprintApplied: false, deployStarted: false, queued: true }
}

export function cancelQueuedDeploy(slot: ExerciseSlot): ExerciseSlot {
  if (!slot.deployQueuedAt) throw new Error("This team has no queued deploy.")
  return updateExerciseSlot(slot.id, { status: "not_deployed", deployQueuedAt: null, lastError: null })
}

/** Start a queued deploy once the Control Zone is ready and a deploy place is free. */
export async function startQueuedDeployIfReady(slot: ExerciseSlot, fallbackAdminKey?: string): Promise<boolean> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey || !slot.deployQueuedAt) return false
  if (deployStaggerHold(slot.id)) return false
  if (!(await controlZoneAcceptsAgents(slot.exerciseId, apiKey)) && (await blueprintNeedsControlZone(slot, apiKey))) return false
  const current = getExerciseSlot(slot.id)
  if (!current?.deployQueuedAt) return false
  await provisionExerciseSlotRange(current, apiKey, "system")
  return true
}

export async function uploadRangeConfig(apiKey: string, rangeId: string, configYaml: string): Promise<string | null> {
  const formData = new FormData()
  formData.append("file", new Blob([configYaml], { type: "application/x-yaml" }), "range-config.yml")
  formData.append("force", "true")
  const upload = await ludusRequest(`/range/config?rangeID=${encodeURIComponent(rangeId)}`, {
    method: "PUT",
    apiKey,
    body: formData,
    timeout: 60_000,
  })
  return upload.error || null
}

/**
 * Provision or redeploy a slot's Ludus range using the service/admin account
 * (never owned by cell users) — via Hot Clone when `slot.hotcloneSourceId` is
 * set, otherwise from `slot.blueprintId`.
 */
export async function provisionExerciseSlotRange(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  actorUsername = "admin",
): Promise<{
  slot: ExerciseSlot
  created: boolean
  blueprintApplied: boolean
  deployStarted: boolean
  hotcloneJobId?: string
  /** The deploy waits for the shared Control Zone or a free deploy place, and starts by itself. */
  queued?: boolean
}> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    throw new Error("No service or admin Ludus API key is configured.")
  }
  if (slot.hotcloneSourceId) {
    assertExerciseHotcloneAllowed()
    const check = await checkCloneSource(slot.hotcloneSourceId, apiKey)
    if (check.problem) throw new Error(check.problem)
    if (getSlotPlan(slot.id).postClone === "running") throw new Error("This team's post-clone setup is still running.")
    if (check.blueprintId && check.blueprintId !== slot.blueprintId) slot = updateExerciseSlot(slot.id, { blueprintId: check.blueprintId })
    setSlotAnalystSeats(slot.id, check.seats)
  }

  // The agent role needs a live Caldera server while the team range deploys.
  if (
    (await blueprintNeedsControlZone(slot, apiKey)) &&
    !(await controlZoneAcceptsAgents(slot.exerciseId, apiKey))
  ) {
    return queueDeploy(slot, false)
  }
  // Checked and claimed without an await in between, so parallel callers cannot both pass.
  if (deployStaggerHold(slot.id)) return queueDeploy(slot, false)
  recordDeployStart(slot.id)
  setPostClone(slot.id, slot.hotcloneSourceId ? "pending" : null, null, null)

  updateExerciseSlot(slot.id, {
    status: "provisioning",
    hotcloneJobId: null,
    cleanSnapshotAt: null,
    lastError: null,
    deployQueuedAt: null,
  })
  setSlotTestingRetry(slot.id, 0, null)
  forgetSlotConfig(slot.rangeId)
  let configYaml = ""
  let created = false
  let blueprintApplied = false
  let deployStarted = false

  try {
    if (slot.hotcloneSourceId) {
      const exists = await rangeExists(apiKey, slot.rangeId)
      const who = await ludusRequest<unknown>("/user", { apiKey }).catch(() => ({ data: null }))
      const callerInfo = who.data ? ludusCallerFromGetUser(who.data, "") : null
      const ownerUsername = callerInfo?.userId || actorUsername.trim() || "admin"
      const started = await startHotcloneDeploy(
        {
          actorUsername: actorUsername.trim() || ownerUsername,
          ownerUsername,
          apiKey,
          isAdmin: true,
          impersonating: false,
          linuxUser: ownerUsername,
        },
        {
          sourceId: slot.hotcloneSourceId,
          entry: "exercise",
          target: exists
            ? { mode: "existing", rangeId: slot.rangeId }
            : {
                mode: "new",
                rangeId: slot.rangeId,
                name: `Exercise Slot: ${slot.name}`.slice(0, 64),
                description: `LUX brokered cyber exercise slot (${slot.exerciseId})`,
              },
        },
      )
      const updated = updateExerciseSlot(slot.id, {
        status: "provisioning",
        hotcloneJobId: started.jobId,
        lastError: null,
      })
      return {
        slot: updated,
        created: !exists,
        blueprintApplied: false,
        deployStarted: true,
        hotcloneJobId: started.jobId,
      }
    }

    const exists = await rangeExists(apiKey, slot.rangeId)
    if (!exists) {
      const who = await ludusRequest<unknown>("/user", { apiKey })
      const caller = who.data ? ludusCallerFromGetUser(who.data, "") : null
      const createBody: Record<string, unknown> = {
        rangeID: slot.rangeId,
        name: `Exercise Slot: ${slot.name}`,
        description: `LUX brokered cyber exercise slot (${slot.exerciseId})`,
      }
      if (caller?.userId) {
        createBody.userID = [caller.userId]
      }
      const res = await ludusRequest("/ranges/create", {
        method: "POST",
        apiKey,
        useAdminEndpoint: true,
        body: createBody,
      })
      if (res.error && res.status !== 409) {
        throw new Error(`Could not create Ludus range ${slot.rangeId}: ${res.error}`)
      }
      if (caller?.userId) {
        await ludusRequest(
          `/ranges/assign/${encodeURIComponent(caller.userId)}/${encodeURIComponent(slot.rangeId)}`,
          { method: "POST", apiKey },
        ).catch(() => null)
        setOwnership(slot.rangeId, caller.userId, caller.userId)
        bustAdminCache()
      }
      created = true
    }

    if (slot.blueprintId) {
      const controlTarget = await resolveExerciseControlCalderaTarget(slot.exerciseId, apiKey)
      let needsUpload = false
      const applyPath = `${ludusBlueprintApiPath(slot.blueprintId, "apply")}?rangeID=${encodeURIComponent(slot.rangeId)}`
      const apply = await ludusRequest(applyPath, {
        method: "POST",
        apiKey,
        timeout: 60_000,
      })
      if (apply.error) {
        const isNotFound = apply.status === 404 || /\b404\b/i.test(apply.error)
        if (!isNotFound) {
          throw new Error(`Could not apply blueprint ${slot.blueprintId}: ${apply.error}`)
        }
        // Fallback for older Ludus servers without /blueprints/{id}/apply:
        // fetch blueprint YAML, substitute {{ range_id }}, patch Control Zone URL, and upload.
        const cfgRes = await ludusRequest<{ result?: string } | string>(
          ludusBlueprintApiPath(slot.blueprintId, "config"),
          { apiKey, timeout: 30_000 },
        )
        const rawYaml =
          typeof cfgRes.data === "string"
            ? cfgRes.data
            : typeof cfgRes.data?.result === "string"
              ? cfgRes.data.result
              : ""
        if (cfgRes.error || !rawYaml.trim()) {
          throw new Error(`Could not apply blueprint ${slot.blueprintId}: ${apply.error}`)
        }
        configYaml = substituteRangeIdInConfig(rawYaml, slot.rangeId)
        needsUpload = true
      } else {
        const applied = await readRangeConfig(apiKey, slot.rangeId)
        if (!applied.yaml.trim()) {
          throw new Error(`Could not read the range config of ${slot.rangeId} after applying the blueprint: ${applied.error || "it is empty"}`)
        }
        configYaml = applied.yaml
      }
      // Substitute 10.CTRL.99.10 with the real Control Zone Caldera URL
      // (or strip placeholder Caldera agent in non-Caldera modes) before starting deploy.
      if (hasControlZonePlaceholder(configYaml)) {
        if (controlTarget.redOpsMode === "caldera" && !(await controlZoneAcceptsAgents(slot.exerciseId, apiKey))) {
          return queueDeploy(slot, created)
        }
        const patched = patchSlotBlueprintYamlForExercise(configYaml, controlTarget)
        if (patched.unresolvedControlPlaceholder && controlTarget.redOpsMode === "caldera") {
          throw new Error(
            "Blueprint requires a shared Control Zone Caldera server (10.CTRL.99.10). Deploy or attach a Control Zone range first.",
          )
        }
        if (patched.changed) {
          configYaml = patched.yaml
          needsUpload = true
          if (patched.reason === "substituted_control_url") await admitTeamToControlZone(slot.exerciseId, slot.rangeId, apiKey)
        }
      }
      const seats = getSlotPlan(slot.id).analystSeats
      const { manifest, problem } = await loadManifest(slot.blueprintId, apiKey)
      if (problem) logWarn(`[exercise] ignoring the manifest of ${slot.blueprintId}: ${problem}`)
      if (seats > 1) {
        if (!manifest?.seats) throw new Error(problem ?? `LUX could not read how ${slot.blueprintId} adds analyst seats. Try again, or use one seat.`)
        const expanded = expandAnalystSeats(configYaml, manifest.seats, seats)
        if (expanded !== configYaml) {
          configYaml = expanded
          needsUpload = true
        }
      }
      if (needsUpload) {
        const uploadError = await uploadRangeConfig(apiKey, slot.rangeId, configYaml)
        if (uploadError) throw new Error(`Could not upload the range config for ${slot.rangeId}: ${uploadError}`)
      }
      blueprintApplied = true
    }

    await startRangeDeploy(apiKey, slot.rangeId, configYaml)
    deployStarted = true
    void ensureHubModeForPowerOn(slot.rangeId, apiKey).catch(() => null)

    const updated = updateExerciseSlot(slot.id, { status: "provisioning", lastError: null })
    return { slot: updated, created, blueprintApplied, deployStarted }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setPostClone(slot.id, null, null, null)
    updateExerciseSlot(slot.id, { status: "error", lastError: msg.slice(0, 500) })
    throw err
  }
}

/**
 * Take a clean baseline snapshot of all mapped VMs in a slot.
 */
export async function snapshotExerciseSlotClean(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  timeoutMs = 120_000,
): Promise<{ slot: ExerciseSlot; snapshotName: string; vmids: number[] }> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) throw new Error("No service or admin Ludus API key is configured.")
  assertPostCloneDone(slot.id)

  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const vmids = vms.map((v) => v.proxmoxId)
  if (vmids.length === 0) {
    throw new Error("Sync or map VMs in this slot before taking a clean snapshot.")
  }

  const res = await ludusRequest(`/snapshots/create?rangeID=${encodeURIComponent(slot.rangeId)}`, {
    method: "POST",
    apiKey,
    body: ludusSnapshotCreateBody({
      snapshotName: slot.cleanSnapshotName,
      description: `LUX exercise clean baseline (${slot.name})`,
      vmids,
      includeRAM: false,
    }),
    timeout: timeoutMs,
  })
  if (res.error) {
    updateExerciseSlot(slot.id, { lastError: res.error.slice(0, 500) })
    throw new Error(`Clean snapshot failed for ${slot.rangeId}: ${res.error}`)
  }

  const updated = updateExerciseSlot(slot.id, { status: "ready", lastError: null, cleanSnapshotAt: Date.now() })
  return { slot: updated, snapshotName: slot.cleanSnapshotName, vmids }
}

/**
 * Reset a slot back to its clean baseline snapshot (and stop active Caldera ops).
 */
export async function resetExerciseSlotToClean(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  opts: { timeoutMs?: number; keepHistory?: boolean } = {},
): Promise<{ slot: ExerciseSlot; snapshotName: string; vmids: number[]; calderaKilled: string[]; archivedEffects: number }> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) throw new Error("No service or admin Ludus API key is configured.")

  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const vmids = vms.map((v) => v.proxmoxId)
  if (vmids.length === 0) {
    throw new Error("No VMs are mapped in this slot to reset.")
  }
  if (slot.cleanSnapshotAt == null) throw new Error("Take a clean snapshot of this team before resetting it.")
  if (slot.status === "resetting" && Date.now() - slot.updatedAt <= STALE_RESET_MS) {
    throw new Error("This team is already being reset.")
  }

  updateExerciseSlot(slot.id, { status: "resetting", lastError: null })

  let calderaKilled: string[] = []
  let warning: string | null = null
  if (resolveCalderaTargetForSlot(slot)) {
    const killed = await calderaKillAllOperations(slot).catch((err: unknown) => ({
      ok: false,
      killed: [] as string[],
      errors: [err instanceof Error ? err.message : String(err)],
    }))
    calderaKilled = killed.killed
    if (!killed.ok) warning = `Caldera operations may still be running: ${killed.errors.join("; ")}`.slice(0, 500)
    invalidateCalderaSlotSnapshotCache(slot.id)
    invalidateCalderaSlotSnapshotCache(slot.exerciseId)
  }

  const res = await ludusRequest(`/snapshots/rollback?rangeID=${encodeURIComponent(slot.rangeId)}`, {
    method: "POST",
    apiKey,
    body: ludusSnapshotByNameBody({
      snapshotName: slot.cleanSnapshotName,
      vmids,
    }),
    timeout: opts.timeoutMs ?? 120_000,
  }).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
  if (res.error) {
    updateExerciseSlot(slot.id, { status: "error", lastError: res.error.slice(0, 500) })
    throw new Error(`Reset rollback failed for ${slot.rangeId}: ${res.error}`)
  }

  const archivedEffects = opts.keepHistory ? 0 : archiveSlotEffects(slot.exerciseId, slot.id)
  const updated = updateExerciseSlot(slot.id, { status: "ready", lastError: warning })
  return { slot: updated, snapshotName: slot.cleanSnapshotName, vmids, calderaKilled, archivedEffects }
}

/**
 * Brokered single-VM power control for an allowed cell user (blue on own slot's
 * blue VMs; red on red VMs; admin on any VM; white cell strictly denied).
 */
export async function brokerExerciseVmPower(
  slot: ExerciseSlot,
  vm: ExerciseVm,
  action: "start" | "stop" | "shutdown" | "reset" | "reboot",
  fallbackAdminKey?: string,
): Promise<{ ok: boolean; error?: string }> {
  // Prefer Proxmox HTTP API with service credentials (supports start/stop/shutdown/reset directly)
  try {
    const creds = resolveExerciseProxmoxCredentials()
    const res = await proxmoxVmPowerAction(creds, vm.proxmoxId, action)
    if (res.ok) return { ok: true }
    // If start/stop fails via Proxmox, fall back to Ludus API for start/stop
    if (action !== "start" && action !== "stop") return res
  } catch (err) {
    if (action !== "start" && action !== "stop") {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    return { ok: false, error: "Neither Proxmox service credentials nor Ludus service API key are configured." }
  }
  const path =
    action === "start"
      ? `/range/poweron?rangeID=${encodeURIComponent(slot.rangeId)}`
      : `/range/poweroff?rangeID=${encodeURIComponent(slot.rangeId)}`
  const res = await ludusRequest(path, {
    method: "PUT",
    apiKey,
    body: { machines: [vm.name] },
    timeout: 45_000,
  })
  if (res.error) return { ok: false, error: res.error }
  return { ok: true }
}
