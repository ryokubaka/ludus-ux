/**
 * The one way a Hot Clone job or a source delete removes a Ludus range.
 *
 * Deleting a range destroys every VM in its pool, and Ludus reuses range IDs and numbers. So a
 * range goes only when, right before the DELETE, all of this was read and matched: the range is
 * the one the job created, and its pool holds nothing the caller did not make. Evidence that is
 * missing, hidden, partial, or unreadable means the range stays and the caller reports it.
 */
import "server-only"
import type { RangeObject } from "@/lib/core/types"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { hostOps } from "@/lib/hotclone/host-ops"
import { deleteRangeAndWait, getRange, isLudusNotFound } from "@/lib/hotclone/ludus-range"
import type { HotcloneRangeEvidence, HotcloneTargetProbe } from "@/lib/hotclone/types"

/** Goes into the Ludus description of a range a job creates. No other range carries it. */
export function rangeJobMarker(jobId: string): string {
  return `[lux-job:${jobId}]`
}

export interface RangeClaim {
  jobId: string
  /** The name the job sent to Ludus with the create. */
  name: string
  /** `HotcloneRangeEvidence.rangeMarkerSeen`. Undefined when the range was never read back. */
  markerSeen?: boolean
  /** From the recorded create answer. Undefined when that answer was never saved. */
  createdNumber?: number
  createdUserId?: string
}

/** The claim a job's own durable state supports. `fallbackName` is for a job started before LUX recorded the name. */
export function rangeClaimFromState(
  jobId: string,
  state: HotcloneRangeEvidence & { targetRangeNumber?: number; targetUserId?: string },
  fallbackName: string,
): RangeClaim {
  // After an unanswered DELETE the owner may have made the range again with the same name and number.
  const markerSeen = state.rangeDeleteStartedAt != null ? true : state.rangeMarkerSeen
  return {
    jobId,
    name: state.createdRangeName ?? fallbackName,
    ...(markerSeen !== undefined ? { markerSeen } : {}),
    ...(state.targetRangeNumber != null ? { createdNumber: state.targetRangeNumber } : {}),
    ...(state.targetUserId ? { createdUserId: state.targetUserId } : {}),
  }
}

/**
 * The router Ludus names itself for this range: `<rangeId>-router-debian<version>`. A backup of it, or
 * another range's router, is not a match. A router the config names differently is the caller's to allow.
 */
export function isOwnRouterVmName(name: string, rangeId: string): boolean {
  const prefix = `${rangeId}-`
  return rangeId !== "" && name.startsWith(prefix) && /^router-debian\d+(?:-x64)?$/.test(name.slice(prefix.length))
}

export type RangeIdentity = "ours" | "other" | "unknown"

/**
 * Whether the range Ludus lists now is the one a job created. The ID proves nothing: someone else
 * can take it. The job marker does. A Ludus that was seen to hide descriptions leaves the recorded
 * create answer, and then the number, the name, and the owner must all be present and equal.
 */
export function rangeIdentity(
  range: { name?: string; description?: string; rangeNumber?: number; userID?: string },
  claim: RangeClaim,
): RangeIdentity {
  const description = (range.description ?? "").trim()
  if (description.includes(rangeJobMarker(claim.jobId))) return "ours"
  if (claim.createdNumber == null || range.rangeNumber == null) return "unknown"
  if (range.rangeNumber !== claim.createdNumber) return "other"
  // The marker should be here, or Ludus was never seen to hide it.
  if (description || claim.markerSeen !== false) return "unknown"
  const name = (range.name ?? "").trim()
  const owner = (range.userID ?? "").trim()
  const sameName = name !== "" && name === claim.name.trim()
  const sameOwner = owner !== "" && owner === (claim.createdUserId ?? "").trim()
  return sameName && sameOwner ? "ours" : "unknown"
}

/** Only a 404 is "gone". A range the key may not read (400, 403) and any other failure throw. */
export async function inspectClaimedRange(
  apiKey: string,
  rangeId: string,
  claim: RangeClaim,
): Promise<{ identity: "gone" } | { identity: RangeIdentity; range: RangeObject }> {
  let range: RangeObject
  try {
    range = await getRange(apiKey, rangeId)
  } catch (err) {
    if (isLudusNotFound(err)) return { identity: "gone" }
    throw err
  }
  return { identity: rangeIdentity(range, claim), range }
}

/** Tests shorten the pause. */
export const destroyGateTiming = { readAttempts: 4, readRetryMs: 5_000 }

/** Throws unless `rangeId` is, right now, the range the job created. A short Ludus outage is retried. */
export async function assertClaimedRange(apiKey: string, rangeId: string, claim: RangeClaim): Promise<RangeObject> {
  for (let attempt = 1; ; attempt++) {
    let seen: Awaited<ReturnType<typeof inspectClaimedRange>>
    try {
      seen = await inspectClaimedRange(apiKey, rangeId, claim)
    } catch (err) {
      if (attempt >= destroyGateTiming.readAttempts) throw err
      await new Promise((resolve) => setTimeout(resolve, destroyGateTiming.readRetryMs))
      continue
    }
    if (seen.identity === "ours") return seen.range
    throw new HotcloneError(
      "target_exists",
      seen.identity === "unknown"
        ? `LUX cannot confirm that range ${rangeId} is the one this job created. It was left alone.`
        : `Range ${rangeId} is not the one this job created. It was replaced or deleted in Ludus.`,
    )
  }
}

/** `hotclone-target-probe`, or an error when the host could not read the pool. */
export async function probeTarget(rangeId: string, rangeNumber: number): Promise<HotcloneTargetProbe> {
  const probe = await hostOps.targetProbe(rangeId, rangeNumber)
  if (probe.poolRead === "failed") {
    throw new HotcloneError("host_op_failed", `The Ludus host could not read pool ${rangeId}.`)
  }
  return probe
}

/** Every VM in the range's pool. Throws when the pool cannot be read in full: that is not an empty pool. */
export async function readPoolMembers(rangeId: string, rangeNumber: number): Promise<Array<{ name: string; vmid: number }>> {
  const probe = await probeTarget(rangeId, rangeNumber)
  if (probe.poolRead === "ok") {
    if ((probe.otherMembers ?? 0) > 0) {
      throw new HotcloneError("target_not_empty", `Pool ${rangeId} also holds something that is not a VM.`)
    }
    return probe.poolVms
  }
  // A helper before v20 answers "empty" when it could not read. `hotclone-facts` fails instead.
  return (await hostOps.facts(rangeId)).vms.map((vm) => ({ name: vm.name, vmid: vm.vmid }))
}

/** Deletes the range a job created. Every check runs after the wait for in-flight work, right before the DELETE. */
export async function deleteClaimedRange(opts: {
  apiKey: string
  rangeId: string
  claim: RangeClaim
  /** VMs the caller made and means to destroy with the range. The range's own Ludus router is always allowed. */
  allowVm?: (vm: { name: string; vmid: number }) => boolean
  /** Runs before the last pool read. Throws to keep the range. */
  recheck?: () => Promise<void>
  /**
   * Persist it: `true` right before the DELETE, `false` when Ludus refused it. If LUX stops in
   * between, only the job marker may identify the range afterwards.
   */
  onDeleting: (started: boolean) => void
}): Promise<void> {
  const { apiKey, rangeId, claim } = opts
  const mustBeOurs = (range: RangeObject) => {
    if (rangeIdentity(range, claim) !== "ours") {
      throw new HotcloneError("target_exists", `Range ${rangeId} changed before the delete. It was left alone.`)
    }
  }
  let deleting = false
  await deleteRangeAndWait(apiKey, rangeId, {
    confirm: async (range) => {
      mustBeOurs(range)
      await opts.recheck?.()
      const foreign = (await readPoolMembers(rangeId, range.rangeNumber)).filter(
        (vm) => !isOwnRouterVmName(vm.name, rangeId) && !opts.allowVm?.(vm),
      )
      if (foreign.length > 0) {
        const names = foreign.map((vm) => `${vm.name} (${vm.vmid})`).join(", ")
        throw new HotcloneError("target_not_empty", `Range ${rangeId} still holds ${names}.`, undefined, { vms: names })
      }
      // The reads above took time. Nothing runs between this answer and the DELETE.
      mustBeOurs(await getRange(apiKey, rangeId))
      deleting = true
      opts.onDeleting(true)
    },
  }).catch((err: unknown) => {
    const status = (err as { ludusStatus?: number })?.ludusStatus ?? 0
    if (deleting && status >= 400 && status < 500 && status !== 408) opts.onDeleting(false)
    throw err
  })
}

/** The VMs that kept `deleteClaimedRange` from deleting, or null for any other error. */
export function poolHolders(err: unknown): string | null {
  if (!isHotcloneError(err) || err.code !== "target_not_empty") return null
  return typeof err.details?.vms === "string" ? err.details.vms : "something that is not a VM"
}
