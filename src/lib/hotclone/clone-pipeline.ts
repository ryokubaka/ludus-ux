/**
 * Shared Hot Clone pipeline primitives reused across deploy, source conversion,
 * and source creation jobs: range create/adopt & rollback, host clone job polling
 * & restart recovery, guest-agent address gate & script execution, and Ludus
 * deploy settling / failure log capture.
 */
import "server-only"
import { mapWithConcurrency } from "@/lib/core/concurrency"
import { HOTCLONE_VMID_MAX, HOTCLONE_VMID_MIN } from "@/lib/hotclone/constants"
import {
  assertClaimedRange,
  deleteClaimedRange,
  inspectClaimedRange,
  poolHolders,
  rangeIdentity,
  rangeJobMarker,
  type RangeClaim,
} from "@/lib/hotclone/destroy-gate"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { linuxReaddressScript, windowsReaddressScript } from "@/lib/hotclone/guest-scripts"
import { hostOps } from "@/lib/hotclone/host-ops"
import {
  createRangeForOwner,
  getRange,
  isLudusNotFound,
  readRangeLogsTail,
  waitRangeSettled,
} from "@/lib/hotclone/ludus-range"
import type {
  HotcloneCloneMember,
  HotcloneGuestAddresses,
  HotcloneGuestExecResult,
  HotcloneGuestShell,
  HotclonePlanDraft,
} from "@/lib/hotclone/types"
import { removeOwnership, setOwnership } from "@/lib/range/range-ownership-store"

export { rangeIdentity, rangeJobMarker, type RangeClaim }

// ── Small shared utilities ───────────────────────────────────────────────────
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function isInHotcloneBand(vmid: number): boolean {
  return Number.isInteger(vmid) && vmid >= HOTCLONE_VMID_MIN && vmid <= HOTCLONE_VMID_MAX
}

export function isNonBandVmid(vmid: number): boolean {
  return Number.isInteger(vmid) && vmid >= 100 && vmid < HOTCLONE_VMID_MIN
}

/**
 * Retries `fn` while the host responds with `plugin_busy` (another `lux-hotclone-*`
 * unit is still winding down) up to `maxMs`.
 */
export async function retryWhileBusy<T>(
  fn: () => Promise<T>,
  opts: { retryMs: number; maxMs: number; onWait?: () => void; notifyOnce?: boolean },
): Promise<T> {
  const deadline = Date.now() + opts.maxMs
  let told = false
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (!isHotcloneError(err) || err.code !== "plugin_busy" || Date.now() >= deadline) throw err
      if (!opts.notifyOnce || !told) {
        told = true
        opts.onWait?.()
      }
      await sleep(opts.retryMs)
    }
  }
}

// ── Range creation, restart adoption, and rollback ───────────────────────────
export interface CreateOrAdoptRangeState {
  createRangeStartedAt?: number
  createdRange?: boolean
  targetRangeNumber?: number
  targetUserId?: string
  rangeMarkerSeen?: boolean
}

/**
 * Creates a new Ludus range or adopts one that a prior attempt created before a
 * process restart. Callers persist `createRangeStartedAt` before `createRangeForOwner`
 * runs, and `createdRange: true` plus `markerSeen` immediately after this returns.
 *
 * When Ludus refuses a first attempt because the ID exists, the start marker is cleared:
 * this job made no range. After a restart the marker stays, since an earlier attempt may have.
 */
export async function createOrAdoptRange(opts: {
  apiKey: string
  adminApiKey?: string
  jobId: string
  rangeId: string
  name: string
  description?: string
  ownerHint: string
  assignedBy: string
  state: CreateOrAdoptRangeState
  markCreateStarted: (startedAt: number | undefined) => void
  log: (line: string) => void
  createdMessage?: (rangeNumber: number) => string
  adoptedMessage?: (rangeNumber: number) => string
}): Promise<{ rangeNumber: number; userId?: string; adopted: boolean; markerSeen?: boolean }> {
  const { apiKey, rangeId, state } = opts
  const adoptedLine = (n: number) =>
    opts.adoptedMessage?.(n) ?? `Adopting range ${rangeId} created before restart (range number ${n}).`

  if (state.createdRange && state.targetRangeNumber != null) {
    await assertClaimedRange(apiKey, rangeId, {
      jobId: opts.jobId,
      name: opts.name,
      markerSeen: state.rangeMarkerSeen,
      createdNumber: state.targetRangeNumber,
      createdUserId: state.targetUserId,
    })
    return {
      rangeNumber: state.targetRangeNumber,
      ...(state.targetUserId ? { userId: state.targetUserId } : {}),
      adopted: true,
      markerSeen: state.rangeMarkerSeen,
    }
  }

  const resumed = state.createdRange === true || state.createRangeStartedAt != null
  const existing = resumed
    ? await getRange(apiKey, rangeId).catch((err: unknown) => {
        if (isLudusNotFound(err)) return null
        throw err
      })
    : null
  if (existing) {
    // The start marker stays set, so rollback reports the range instead of forgetting it.
    if (rangeIdentity(existing, { jobId: opts.jobId, name: opts.name }) !== "ours") {
      throw new HotcloneError("target_exists", `Range ${rangeId} exists, but LUX cannot confirm that this job created it.`)
    }
    const userId = existing.userID || state.targetUserId || undefined
    if (userId) setOwnership(rangeId, userId, opts.assignedBy)
    opts.log(adoptedLine(existing.rangeNumber))
    return { rangeNumber: existing.rangeNumber, ...(userId ? { userId } : {}), adopted: true, markerSeen: true }
  }

  opts.markCreateStarted(Date.now())
  const marker = rangeJobMarker(opts.jobId)
  const created = await createRangeForOwner({
    apiKey,
    ...(opts.adminApiKey ? { adminApiKey: opts.adminApiKey } : {}),
    rangeId,
    name: opts.name,
    description: [opts.description?.trim(), marker].filter(Boolean).join(" "),
    ownerHint: opts.ownerHint,
    assignedBy: opts.assignedBy,
  }).catch((err: unknown) => {
    if (!resumed && isHotcloneError(err) && err.code === "target_exists") opts.markCreateStarted(undefined)
    throw err
  })
  // Learn now whether this Ludus returns descriptions, so rollback knows what a missing marker means.
  const markerSeen = await getRange(apiKey, rangeId).then(
    (range) => (range.description ?? "").includes(marker),
    () => undefined,
  )
  opts.log(
    opts.createdMessage?.(created.rangeNumber) ??
      `Created range ${rangeId} (range number ${created.rangeNumber}).`,
  )
  return { rangeNumber: created.rangeNumber, userId: created.userId, adopted: false, markerSeen }
}

/**
 * Deletes the range a job created, and only that one. Run it after the job's VMs are gone:
 * deleting a range destroys every VM in its pool, so a VM the job did not make keeps the range.
 *
 * Returns `true` if the job created or may have created a range; `false` otherwise.
 */
export async function rollbackCreatedRange(opts: {
  rangeId: string
  claim: RangeClaim
  createdRange?: boolean
  createRangeStartedAt?: number
  /** Set when this job already deleted its range. Whatever holds the ID now is not this job's. */
  rangeRemovedAt?: number
  /** The router name in the config this job uploaded, when it has its own. */
  routerName?: string | null
  /** False while the host clone job may still run. Nothing is deleted then. */
  hostJobEnded: boolean
  apiKey: string | null
  log: (line: string) => void
  attempt: (leftover: string, fn: () => Promise<void>) => Promise<void>
  recordLeft: (leftover: string) => void
  /** The range is gone. Persist it: the ID is free for anyone from here on. */
  onRemoved: () => void
  /** See `deleteClaimedRange`. */
  onDeleting: (started: boolean) => void
}): Promise<boolean> {
  const { rangeId } = opts
  if (opts.createdRange !== true && opts.createRangeStartedAt == null) return false
  const label = `range ${rangeId}`
  if (opts.rangeRemovedAt != null) return true

  if (!opts.hostJobEnded) {
    opts.recordLeft(label)
    opts.log(`The host clone job may still be writing to ${rangeId}, so the range was not deleted.`)
    return true
  }
  if (!opts.apiKey) {
    opts.recordLeft(label)
    opts.log(`The Ludus key for this job is gone, so range ${rangeId} was not deleted.`)
    return true
  }

  const key = opts.apiKey
  await opts.attempt(label, async () => {
    // A range the key may not read is not gone. It throws here, and `attempt` reports it as left.
    const seen = await inspectClaimedRange(key, rangeId, opts.claim)
    if (seen.identity === "gone") {
      opts.onRemoved()
      return
    }
    if (seen.identity === "other") {
      opts.onRemoved()
      opts.log(`Range ${rangeId} is not the one this job created, so it was left alone.`)
      return
    }
    if (seen.identity === "unknown") {
      opts.recordLeft(`${label} (LUX cannot confirm that this job created it. Check it in Ludus before you delete it)`)
      opts.log(`LUX cannot confirm that this job created range ${rangeId}, so it was left alone.`)
      return
    }
    try {
      await deleteClaimedRange({
        apiKey: key,
        rangeId,
        claim: opts.claim,
        allowVm: (vm) => opts.routerName != null && vm.name === opts.routerName,
        onDeleting: opts.onDeleting,
      })
    } catch (err) {
      const holders = poolHolders(err)
      if (!holders) throw err
      opts.recordLeft(`${label}, which still holds ${holders}`)
      opts.log(`Range ${rangeId} still holds VMs, so it was not deleted: ${holders}.`)
      return
    }
    opts.onRemoved()
    removeOwnership(rangeId)
    opts.log(`Deleted range ${rangeId}.`)
  })
  return true
}

// ── Host clone output, polling, restart recovery, and rollback VMID recovery ─
export interface RecordedCloneMember {
  sourceVmid: number
  targetVmid: number
  name: string
  os: "linux" | "windows" | "other"
  macs: string[]
  isDc: boolean
}

export function mapAllocatedCloneMembers(
  draft: HotclonePlanDraft,
  members: readonly HotcloneCloneMember[],
  macsBySourceVmid: Record<number, string[]>,
  allocatedVmids: readonly number[],
): RecordedCloneMember[] {
  const bySource = new Map(members.map((m) => [m.sourceVmid, m]))
  return draft.targets.map((target, i) => {
    const member = bySource.get(target.source_vmid)
    return {
      sourceVmid: target.source_vmid,
      targetVmid: allocatedVmids[i]!,
      name: target.name,
      os: member?.os ?? "other",
      macs: macsBySourceVmid[target.source_vmid] ?? [],
      isDc: member?.isDc ?? false,
    }
  })
}

/** Reads `clone.out` from offset 0. */
export async function readFullCloneOutput(
  uuid: string,
  opts?: { maxChunks?: number },
): Promise<{ text: string; rc: number | null; state: string }> {
  const maxChunks = opts?.maxChunks ?? 256
  let offset = 0
  let text = ""
  for (let guard = 0; guard < maxChunks; guard++) {
    const s = await hostOps.cloneStatus(uuid, offset)
    if (!s.chunk) return { text, rc: s.rc, state: s.state }
    text += s.chunk
    offset += Buffer.byteLength(s.chunk, "utf8")
    if (offset >= s.bytes) return { text, rc: s.rc, state: s.state }
  }
  throw new HotcloneError("host_op_failed", "The host clone log is too large to read.")
}

/** How long a job may stay `starting`. The host's own start takes at most a few minutes. */
export const HOST_JOB_START_MAX_MS = 10 * 60_000

/**
 * Waits for a host clone job to end without stopping it. Returns null when the host never said
 * that the job is over: at the timeout, or when it stays `starting` for too long.
 */
export async function waitForHostJob(
  uuid: string,
  opts: { maxMs: number; pollMs: number },
): Promise<"done" | "missing" | null> {
  const deadline = Date.now() + opts.maxMs
  let startingSince: number | null = null
  for (;;) {
    try {
      const s = await hostOps.cloneStatus(uuid, 0)
      if (s.state === "done" || s.state === "missing") return s.state
      if (s.state !== "starting") startingSince = null
      else startingSince ??= Date.now()
    } catch {
      // Keep asking until the deadline.
    }
    if (startingSince !== null && Date.now() - startingSince >= HOST_JOB_START_MAX_MS) return null
    if (Date.now() >= deadline) return null
    await sleep(opts.pollMs)
  }
}

export type ResumedHostCloneAction = "resume" | "restart_fresh" | "abandon_unrecorded"

/**
 * Inspects a host clone UUID persisted before a process restart so the job neither
 * starts a duplicate clone beside a running one nor silently loses track of VMIDs.
 */
export async function probeResumedHostClone(opts: {
  uuid: string
  offset: number
  hasRecordedVmids: boolean
  missingRecordedMessage?: string
}): Promise<ResumedHostCloneAction> {
  const probe = await hostOps.cloneStatus(opts.uuid, opts.offset)
  if (probe.state === "missing") {
    if (opts.hasRecordedVmids) {
      throw new HotcloneError(
        "clone_failed",
        opts.missingRecordedMessage ?? "The host clone job is gone after a restart. Its result is unknown.",
      )
    }
    return "restart_fresh"
  }
  if (!opts.hasRecordedVmids) return "abandon_unrecorded"
  return "resume"
}

/**
 * Follows a host clone job until `done`, forwarding non-JSON progress lines to `log`
 * and persisting `offset` after each chunk. Never consults cancel.
 */
export async function followHostClone(opts: {
  uuid: string
  initialOffset: number
  onOffset: (offset: number) => void
  log: (line: string) => void
  pollMs: number
  maxMs: number
  pollErrorLimit?: number
  timeoutMessage?: string
  missingMessage?: string
  skipJsonLines?: boolean
}): Promise<{ rc: number | null }> {
  let offset = opts.initialOffset
  let carry = ""
  let inJson = false
  let errors = 0
  const deadline = Date.now() + opts.maxMs
  let startingSince: number | null = null
  const errorLimit = Math.max(1, opts.pollErrorLimit ?? 1)

  const emit = (line: string) => {
    const trimmed = line.replace(/\r$/, "")
    if (opts.skipJsonLines) {
      const t = trimmed.trim()
      if (
        t &&
        !t.startsWith("{") &&
        !t.startsWith("}") &&
        !t.startsWith("[") &&
        !t.startsWith("]") &&
        !t.startsWith("\"")
      ) {
        opts.log(t)
      }
      return
    }
    if (trimmed === "[") inJson = true
    if (!inJson && trimmed.trim()) opts.log(trimmed)
  }

  for (;;) {
    let s: Awaited<ReturnType<typeof hostOps.cloneStatus>>
    try {
      s = await hostOps.cloneStatus(opts.uuid, offset)
      errors = 0
    } catch (err) {
      errors++
      if ((isHotcloneError(err) && err.code === "helper_outdated") || errors >= errorLimit) throw err
      await sleep(opts.pollMs)
      continue
    }
    if (s.state === "missing") {
      throw new HotcloneError(
        "clone_failed",
        opts.missingMessage ?? "The host clone job disappeared before it finished.",
      )
    }
    if (s.state !== "starting") startingSince = null
    else if (Date.now() - (startingSince ??= Date.now()) >= HOST_JOB_START_MAX_MS) {
      throw new HotcloneError("clone_failed", "The host cannot confirm that the clone job started.")
    }
    if (s.chunk) {
      const text = carry + s.chunk
      const cut = text.lastIndexOf("\n")
      carry = cut >= 0 ? text.slice(cut + 1) : text
      if (cut >= 0) for (const line of text.slice(0, cut).split("\n")) emit(line)
      offset += Buffer.byteLength(s.chunk, "utf8")
      opts.onOffset(offset)
      if (s.state !== "done" || offset < s.bytes) continue
    }
    if (s.state === "done") {
      if (carry) emit(carry)
      return { rc: s.rc }
    }
    if (Date.now() >= deadline) {
      throw new HotcloneError(
        "clone_failed",
        opts.timeoutMessage ?? "The host clone job did not finish in time.",
      )
    }
    await sleep(opts.pollMs)
  }
}

/** Fallback for a host without `hotclone-job-cleanup` or without the job record: match by LUX's own record. */
async function matchRecordedVms(
  rangeId: string,
  members: readonly RecordedCloneMember[],
): Promise<{ ours: number[]; kept: number[] }> {
  const byVmid = new Map((await hostOps.facts(rangeId)).vms.map((vm) => [vm.vmid, vm]))
  const ours: number[] = []
  const kept: number[] = []
  for (const member of members) {
    const vm = byVmid.get(member.targetVmid)
    if (!vm) continue
    const want = member.macs.map((mac) => mac.toUpperCase()).sort().join()
    const have = vm.nics.map((nic) => (nic.mac ?? "").toUpperCase()).sort().join()
    if (want && want === have && vm.name === member.name) ours.push(member.targetVmid)
    else kept.push(member.targetVmid)
  }
  return { ours, kept }
}

/**
 * Rollback step 1: waits for an in-flight host clone job, then removes the VMs it made.
 * The host picks them from the job's own plan and checks each VM's name and MACs, so it
 * covers a crash before LUX saved the VMIDs and never touches a VM that only shares the
 * pool or reused a VMID. `hostJobEnded: false` means nothing on the target may change.
 * `vmsLeft` null means the cleanup did not finish, so any VM of the job may be left.
 */
export async function rollbackHostClone(opts: {
  hostJobUuid?: string
  cloneDone?: boolean
  rangeId: string
  recordedVmids?: readonly number[]
  members: readonly RecordedCloneMember[]
  waitOpts: { maxMs: number; pollMs: number }
  busyOpts: { retryMs: number; maxMs: number }
  /** The older per-VMID cleanup. Only gets VMIDs that match LUX's record. */
  cleanupVmids: (vmids: number[]) => Promise<void>
  log: (line: string) => void
  attempt: (leftover: string, fn: () => Promise<void>) => Promise<void>
  recordLeft: (leftover: string) => void
}): Promise<{ hostJobEnded: boolean; vmsLeft: Array<{ vmid: number; name?: string }> | null }> {
  const uuid = opts.hostJobUuid
  if (!uuid) return { hostJobEnded: true, vmsLeft: [] }
  const recorded = opts.recordedVmids ?? opts.members.map((m) => m.targetVmid)
  const label = recorded.length > 0
    ? `VMs ${recorded.join(", ")} on the Ludus host`
    : `the VMs of host clone job ${uuid} in ${opts.rangeId}`

  let state: "done" | "missing" | null = "done"
  if (!opts.cloneDone) {
    opts.log("Waiting for the host clone job to end.")
    state = await waitForHostJob(uuid, opts.waitOpts)
  }
  if (state === null) {
    opts.recordLeft(`the host clone job ${uuid}, which is still running`)
    opts.recordLeft(label)
    return { hostJobEnded: false, vmsLeft: null }
  }
  // Host job state is persistent, so a missing job with no recorded VM never started.
  if (state === "missing" && recorded.length === 0) return { hostJobEnded: true, vmsLeft: [] }

  const busy = { ...opts.busyOpts, onWait: () => opts.log("The host is still finishing the clone. Retrying the cleanup.") }
  let vmsLeft: Array<{ vmid: number; name?: string }> | null = null
  const report = (removed: readonly number[], kept: ReadonlyArray<{ vmid: number; reason: string }>) => {
    vmsLeft = kept.map((vm) => {
      const name = opts.members.find((m) => m.targetVmid === vm.vmid)?.name
      return { vmid: vm.vmid, ...(name ? { name } : {}) }
    })
    if (removed.length > 0) opts.log(`Removed cloned VMs ${removed.join(", ")}.`)
    for (const vm of kept) {
      opts.log(`VM ${vm.vmid} was left alone: ${vm.reason}.`)
      opts.recordLeft(`VM ${vm.vmid} on the Ludus host (${vm.reason})`)
    }
  }

  await opts.attempt(label, async () => {
    if (state === "done") {
      try {
        const res = await retryWhileBusy(() => hostOps.jobCleanup(uuid, opts.rangeId), busy)
        report(res.removed, res.kept)
        return
      } catch (err) {
        if (!isHotcloneError(err) || err.code !== "helper_outdated") throw err
      }
    }
    if (opts.members.length === 0) {
      throw new HotcloneError("host_op_failed", "LUX has no record that identifies the VMs this job made. Check the range in Proxmox.")
    }
    // Matched again on every retry: a VMID can change hands while the host is busy.
    const { ours, kept } = await retryWhileBusy(async () => {
      const match = await matchRecordedVms(opts.rangeId, opts.members)
      if (match.ours.length > 0) await opts.cleanupVmids(match.ours)
      return match
    }, busy)
    report(ours, kept.map((vmid) => ({ vmid, reason: "it does not match the VM this job made" })))
  })
  return { hostJobEnded: true, vmsLeft }
}

// ── Guest agent helpers (H9 address gate, settle, ordered script runner) ─────
export function readdressScriptForMember(
  member: { os: "linux" | "windows" | "other" },
  srcOctet: number,
  tgtOctet: number,
): { shell: HotcloneGuestShell; text: string } {
  return member.os === "linux"
    ? { shell: "sh", text: linuxReaddressScript(srcOctet, tgtOctet) }
    : { shell: "powershell", text: windowsReaddressScript(srcOctet, tgtOctet) }
}

/**
 * The H9 address gate: throws `guest_readdress_failed` unless every target VM's
 * guest agent answers and none reports a `10.<srcOctet>.` address.
 */
export async function assertNoSourceAddresses(opts: {
  fetchAddresses: () => Promise<HotcloneGuestAddresses[]>
  vmids: readonly number[]
  srcOctet: number
  tgtOctet: number
  attempts: number
  retryMs: number
  retryOnSourceAddress?: boolean
  subjectLabel: string
  sourceLabel: string
}): Promise<void> {
  const prefix = opts.srcOctet === opts.tgtOctet ? null : `10.${opts.srcOctet}.`
  const maxAttempts = Math.max(1, opts.attempts)
  let silent: number[] = []

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const rows = await opts.fetchAddresses()
    const byVmid = new Map(rows.map((row) => [row.vmid, row]))
    const holding: string[] = []
    silent = []

    for (const vmid of opts.vmids) {
      const row = byVmid.get(vmid)
      if (!row || !row.agentOk) {
        silent.push(vmid)
        continue
      }
      const bad = prefix ? row.ips.filter((ip) => ip.startsWith(prefix)) : []
      if (bad.length > 0) holding.push(`VM ${vmid} (${bad.join(", ")})`)
    }

    if (holding.length === 0 && silent.length === 0) return

    if (holding.length > 0 && (!opts.retryOnSourceAddress || attempt >= maxAttempts)) {
      throw new HotcloneError(
        "guest_readdress_failed",
        `These ${opts.subjectLabel} still hold a source range address: ${holding.join("; ")}. Ludus was not started, so the ${opts.sourceLabel} is untouched.`,
      )
    }

    if (attempt < maxAttempts) {
      await sleep(opts.retryMs)
    }
  }

  throw new HotcloneError(
    "guest_readdress_failed",
    `The guest agent did not answer on VM ${silent.join(", ")}, so its address could not be checked. Ludus was not started.`,
  )
}

/**
 * qemu-ga can answer one ping and drop right after boot. Require consecutive
 * all-ready reads before running guest scripts.
 */
export async function waitForStableGuestAgents(opts: {
  fetchAddresses: () => Promise<HotcloneGuestAddresses[]>
  vmids: readonly number[]
  attempts: number
  retryMs: number
  requiredConsecutive?: number
  failureMessage?: string
}): Promise<void> {
  const need = opts.requiredConsecutive ?? 2
  const maxAttempts = Math.max(1, opts.attempts)
  let stable = 0

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const rows = await opts.fetchAddresses()
    const byVmid = new Map(rows.map((r) => [r.vmid, r]))
    const ready = opts.vmids.every((vmid) => byVmid.get(vmid)?.agentOk === true)
    if (ready) {
      stable += 1
      if (stable >= need) return
    } else {
      stable = 0
    }
    if (attempt < maxAttempts) {
      await sleep(opts.retryMs)
    }
  }

  throw new HotcloneError(
    "guest_readdress_failed",
    opts.failureMessage ?? "The guest agent did not stay ready on every converted VM. Ludus was not started.",
  )
}

/**
 * Runs one guest script per member, domain controllers first, with bounded
 * concurrency and retries. Throws `failCode` naming every member that failed.
 */
export async function runGuestScriptsOrdered<
  M extends { name: string; targetVmid: number; isDc: boolean },
>(opts: {
  members: readonly M[]
  concurrency: number
  exec: (member: M, shell: HotcloneGuestShell, script: string) => Promise<HotcloneGuestExecResult>
  script: (member: M) => { shell: HotcloneGuestShell; text: string }
  marker: string
  attempts: number
  retryMs: number
  failCode: "guest_readdress_failed" | "guest_cleanup_failed"
  what: string
  log: (line: string) => void
}): Promise<void> {
  const failed: string[] = []

  const runOne = async (member: M) => {
    const { shell, text } = opts.script(member)
    let last = "no output"
    for (let attempt = 1; attempt <= opts.attempts; attempt++) {
      try {
        const res = await opts.exec(member, shell, text)
        if (res.exitCode === 0 && res.output.includes(opts.marker)) {
          opts.log(`${member.name}: ${opts.what} done.`)
          return
        }
        last = `exit ${res.exitCode}: ${res.output.trim().split("\n").slice(-3).join(" | ").slice(0, 400) || "no output"}`
      } catch (err) {
        if (isHotcloneError(err) && err.code === "helper_outdated") throw err
        last = errorText(err)
      }
      opts.log(`${member.name}: ${opts.what} attempt ${attempt} of ${opts.attempts} failed (${last}).`)
      if (attempt < opts.attempts) await sleep(opts.retryMs)
    }
    failed.push(`${member.name}: ${last}`)
  }

  const dcs = opts.members.filter((m) => m.isDc)
  const rest = opts.members.filter((m) => !m.isDc)
  if (dcs.length > 0) await mapWithConcurrency(dcs, opts.concurrency, runOne)
  if (rest.length > 0) await mapWithConcurrency(rest, opts.concurrency, runOne)

  if (failed.length > 0) {
    throw new HotcloneError(opts.failCode, `${opts.what} failed on ${failed.join("; ")}`)
  }
}

// ── Ludus deploy settling & failure log capture ──────────────────────────────
export async function waitForLudusRangeDeploy(opts: {
  apiKey: string
  rangeId: string
  requestedAt: number
  log: (line: string) => void
  cancelled?: () => boolean
  progressIntervalMs?: number
}): Promise<"SUCCESS" | "ERROR" | "ABORTED" | "TIMEOUT"> {
  const intervalMs = opts.progressIntervalMs ?? 60_000
  let lastLog = Date.now()
  return waitRangeSettled(opts.apiKey, opts.rangeId, {
    requestedAt: opts.requestedAt,
    ...(opts.cancelled ? { cancelled: opts.cancelled } : {}),
    onPoll: (rangeState) => {
      if (Date.now() - lastLog >= intervalMs) {
        lastLog = Date.now()
        opts.log(`Range state: ${rangeState}`)
      }
    },
  })
}

export async function captureLudusDeployFailure(
  apiKey: string,
  rangeId: string,
  log: (line: string) => void,
): Promise<{ lines: string[]; summary: string | null }> {
  const tail = await readRangeLogsTail(apiKey, rangeId)
  if (tail.lines.length > 0) {
    log(`Last ${tail.lines.length} line(s) of Ludus deploy log for ${rangeId}:`)
    for (const line of tail.lines) log(`Ludus: ${line}`)
  }
  return tail
}
