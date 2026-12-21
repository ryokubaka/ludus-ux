/**
 * Effective-user target range discovery and ownership enforcement for Hot Clone deploys.
 *
 * Always queries Ludus with `caller.apiKey` via `GET /ranges/accessible` and `GET /user`
 * (never `/range/all`), so even an admin who is not impersonating only sees and may target
 * ranges they personally own, and an impersonating admin sees and targets only the
 * impersonated user's ranges.
 */
import "server-only"
import { mapWithConcurrency } from "@/lib/core/concurrency"
import type { RangeAccessEntry, RangeObject } from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import type { HotcloneCaller } from "@/lib/hotclone/access"
import { HotcloneError } from "@/lib/hotclone/errors"
import { getRange, LudusRangeError } from "@/lib/hotclone/ludus-range"
import { listSources } from "@/lib/hotclone/store"
import type { HotcloneTargetRange, HotcloneTargetRangesResponse } from "@/lib/hotclone/types"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { getAllOwnership } from "@/lib/range/range-ownership-store"

const DETAIL_CONCURRENCY = 6

export function countNonRouterRangeVms(range: Pick<RangeObject, "VMs" | "vms" | "numberOfVMs">): {
  vmCount: number
  routerOnly: boolean
} {
  const vms = Array.isArray(range.VMs) ? range.VMs : Array.isArray(range.vms) ? range.vms : []
  const nonRouter = vms.filter((vm) => !isLudusRangeRouterVmName(vm.name || vm.vmName))
  const routerCount = vms.length - nonRouter.length
  const counted = typeof range.numberOfVMs === "number" ? range.numberOfVMs : vms.length
  const extraCounted = counted > vms.length ? Math.max(0, counted - routerCount) : 0
  const vmCount = Math.max(nonRouter.length, extraCounted)
  const routerOnly = vmCount === 0 && (routerCount > 0 || counted > 0)
  return { vmCount, routerOnly }
}

/**
 * Pure ownership check for one range entry against the resolved effective user ID.
 * Returns false if the range is a protected Hot Clone source, is explicitly owned by
 * a different user in SQLite or Ludus, or is only accessible via a non-direct (e.g. Group) share.
 */
export function isTargetRangeOwnedByEffectiveUser(args: {
  rangeId: string
  accessType?: string | null
  effectiveOwnerId: string | null
  storedOwnerId?: string | null
  embeddedOwnerId?: string | null
  sourceRangeIds: ReadonlySet<string>
}): boolean {
  const id = args.rangeId.trim()
  if (!id || args.sourceRangeIds.has(id)) return false

  const effectiveLower = args.effectiveOwnerId?.trim().toLowerCase() || null
  const matchesOwner = (raw: string | null | undefined): boolean | null => {
    const val = raw?.trim().toLowerCase() || ""
    if (!val || !effectiveLower) return null
    return val === effectiveLower
  }

  const storedMatch = matchesOwner(args.storedOwnerId)
  if (storedMatch === false) return false

  const embeddedMatch = matchesOwner(args.embeddedOwnerId)
  if (embeddedMatch === false) return false

  const access = (args.accessType ?? "").trim().toLowerCase()
  if (access && access !== "direct" && storedMatch !== true && embeddedMatch !== true) {
    return false
  }

  return true
}

function embeddedOwnerOf(range: RangeObject): string | null {
  const ext = range as RangeObject & { ownerID?: string; owner?: string }
  const val = (range.userID || ext.ownerID || ext.owner || "").trim()
  return val || null
}

function safeOwnershipMap(): Map<string, string> {
  try {
    return getAllOwnership()
  } catch {
    return new Map()
  }
}

async function loadCallerAccessContext(caller: HotcloneCaller): Promise<{
  entries: RangeAccessEntry[]
  effectiveOwnerId: string | null
  ownershipMap: Map<string, string>
  sourceRangeIds: Set<string>
}> {
  const [accRes, whoRes] = await Promise.all([
    ludusRequest<unknown>("/ranges/accessible", { apiKey: caller.apiKey, timeout: 30_000 }),
    ludusRequest<unknown>("/user", { apiKey: caller.apiKey, timeout: 15_000 }),
  ])

  if (accRes.error || accRes.status >= 400) {
    const detail = (accRes.error || `HTTP ${accRes.status}`).slice(0, 300)
    throw new LudusRangeError(`Ludus could not list accessible ranges: ${detail}`, accRes.status)
  }

  const entries = extractArray<RangeAccessEntry>(accRes.data)
  const profile =
    (!whoRes.error && whoRes.status === 200
      ? ludusCallerFromGetUser(whoRes.data, caller.ownerUsername) ??
        (caller.linuxUser && caller.linuxUser !== caller.ownerUsername
          ? ludusCallerFromGetUser(whoRes.data, caller.linuxUser)
          : undefined) ??
        ludusCallerFromGetUser(whoRes.data, "")
      : undefined)

  const effectiveOwnerId = (profile?.userId || caller.ownerUsername || "").trim() || null
  const ownershipMap = safeOwnershipMap()
  const sourceRangeIds = new Set(listSources().map((s) => s.rangeId))

  return { entries, effectiveOwnerId, ownershipMap, sourceRangeIds }
}

/**
 * Lists existing ranges owned by the effective user (never all users' ranges, even for admins)
 * that can be selected as a Hot Clone deploy target. Excludes Hot Clone sources and group-shared ranges.
 */
export async function listOwnedTargetRanges(caller: HotcloneCaller): Promise<HotcloneTargetRangesResponse> {
  const { entries, effectiveOwnerId, ownershipMap, sourceRangeIds } = await loadCallerAccessContext(caller)

  const candidates: RangeAccessEntry[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const id = (entry?.rangeID ?? "").trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    if (
      !isTargetRangeOwnedByEffectiveUser({
        rangeId: id,
        accessType: entry.accessType,
        effectiveOwnerId,
        storedOwnerId: ownershipMap.get(id),
        sourceRangeIds,
      })
    ) {
      continue
    }
    candidates.push(entry)
  }

  const resolved = await mapWithConcurrency(
    candidates,
    DETAIL_CONCURRENCY,
    async (entry): Promise<HotcloneTargetRange | null> => {
      const id = entry.rangeID.trim()
      let range: RangeObject | null = null
      try {
        range = await getRange(caller.apiKey, id)
      } catch {
        // Fall back to the accessible entry if detail lookup failed transiently;
        // omit if we cannot verify ownership safely when detail fails with 403/404.
        return null
      }
      if (
        !isTargetRangeOwnedByEffectiveUser({
          rangeId: id,
          accessType: entry.accessType,
          effectiveOwnerId,
          storedOwnerId: ownershipMap.get(id),
          embeddedOwnerId: embeddedOwnerOf(range),
          sourceRangeIds,
        })
      ) {
        return null
      }
      const { vmCount, routerOnly } = countNonRouterRangeVms(range)
      const rangeNumber = Number.isInteger(range.rangeNumber)
        ? range.rangeNumber
        : Number.isInteger(entry.rangeNumber)
          ? entry.rangeNumber
          : null
      return {
        rangeId: id,
        name: (range.name || id).trim(),
        rangeNumber,
        rangeState: String(range.rangeState ?? "").trim().toUpperCase(),
        testingEnabled: range.testingEnabled === true,
        vmCount,
        routerOnly,
      }
    },
  )

  const ranges = resolved
    .filter((r): r is HotcloneTargetRange => r !== null)
    .sort((a, b) => (a.rangeNumber ?? 9999) - (b.rangeNumber ?? 9999) || a.rangeId.localeCompare(b.rangeId))

  return { ranges }
}

/**
 * Verifies that `rangeId` exists and is directly owned by the effective user (even when the
 * caller is an admin who could otherwise read any user's range via `GET /range?rangeID=...`).
 */
export async function verifyOwnedTargetRange(caller: HotcloneCaller, rangeId: string): Promise<RangeObject> {
  const id = rangeId.trim()
  const { entries, effectiveOwnerId, ownershipMap, sourceRangeIds } = await loadCallerAccessContext(caller)

  const entry = entries.find((e) => (e?.rangeID ?? "").trim() === id)
  if (!entry) {
    throw new HotcloneError("target_invalid", `Range ${id} does not exist or is not yours.`, 404)
  }

  if (
    !isTargetRangeOwnedByEffectiveUser({
      rangeId: id,
      accessType: entry.accessType,
      effectiveOwnerId,
      storedOwnerId: ownershipMap.get(id),
      sourceRangeIds,
    })
  ) {
    throw new HotcloneError("target_invalid", `Range ${id} does not exist or is not yours.`, 404)
  }

  let range: RangeObject
  try {
    range = await getRange(caller.apiKey, id)
  } catch {
    throw new HotcloneError("target_invalid", `Range ${id} does not exist or is not yours.`, 404)
  }

  if (
    !isTargetRangeOwnedByEffectiveUser({
      rangeId: id,
      accessType: entry.accessType,
      effectiveOwnerId,
      storedOwnerId: ownershipMap.get(id),
      embeddedOwnerId: embeddedOwnerOf(range),
      sourceRangeIds,
    })
  ) {
    throw new HotcloneError("target_invalid", `Range ${id} does not exist or is not yours.`, 404)
  }

  return range
}
