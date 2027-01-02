import "server-only"

import { getAdminData, type AdminData } from "@/lib/admin/admin-data"
import type { RangeObject, UserObject } from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import { groupHolders } from "@/lib/exercise/group-access"
import { detectControlZoneRanges, isInternalExerciseSystemUser } from "@/lib/exercise/options-helpers"
import { normalizeLudusRangeVms } from "@/lib/exercise/range-read"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { classifyLudusVmForExercise } from "@/lib/exercise/slot-lifecycle"
import { listExerciseRecords } from "@/lib/exercise/store"
import { ludusRequest } from "@/lib/ludus/ludus-client"

const lower = (value: string | null | undefined) => (value || "").trim().toLowerCase()

function isOrdinaryUser(user: UserObject): boolean {
  return !user.isAdmin && lower(user.userID) !== "root" && !isInternalExerciseSystemUser(user.userID || "")
}

/** A non-admin who owns this range or has it as their default, going by what the admin listing knows. */
export function knownRangeHolder(data: Pick<AdminData, "users" | "ownership">, range: Pick<RangeObject, "rangeID" | "userID">): string | null {
  const id = lower(range.rangeID)
  const owners = new Set([lower(data.ownership[range.rangeID]), lower(range.userID), id].filter(Boolean))
  const holder = data.users.find(
    (u) => isOrdinaryUser(u) && (owners.has(lower(u.userID)) || lower(u.defaultRangeID || u.rangeID) === id),
  )
  return holder?.userID ?? null
}

export function holderMessage(rangeId: string, holder: string): string {
  return `${holder} has direct access to range ${rangeId} and could bypass the exercise. Use a range only admins can access.`
}

export function controlZoneMessage(rangeId: string): string {
  return `Range ${rangeId} is a Control Zone and cannot be a team's range.`
}

async function grantedHolder(apiKey: string, rangeId: string, users: readonly UserObject[]): Promise<string | null> {
  const res = await ludusRequest<unknown>(`/ranges/${encodeURIComponent(rangeId)}/users`, { apiKey, timeout: 15_000 }).catch(() => null)
  if (!res || res.error || res.data == null) return null
  const ordinary = new Map(users.filter(isOrdinaryUser).map((u) => [lower(u.userID), u.userID]))
  for (const entry of extractArray<unknown>(res.data)) {
    const id = typeof entry === "string" ? entry : (entry as { userID?: unknown } | null)?.userID
    if (typeof id === "string" && ordinary.has(lower(id))) return ordinary.get(lower(id))!
  }
  return null
}

/** Refuse ranges that are Control Zones or that non-admin users reach directly. Unknown IDs are new ranges. */
export async function assertRangesAttachable(
  rangeIds: readonly string[],
  fallbackAdminKey: string,
  controlRangeId?: string | null,
): Promise<void> {
  const wanted = rangeIds.map((id) => id.trim()).filter(Boolean)
  if (wanted.length === 0) return
  const linked = [controlRangeId ?? "", ...listExerciseRecords().map((ex) => ex.controlRangeId ?? "")].filter(Boolean)
  for (const id of wanted) {
    if (linked.some((c) => lower(c) === lower(id))) throw new Error(controlZoneMessage(id))
  }
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) return
  const data = await getAdminData(apiKey, { bypassCache: true }).catch(() => null)
  if (!data) throw new Error("Could not check who has access to these ranges. Try again in a moment.")
  let viaGroup: Awaited<ReturnType<typeof groupHolders>> | null = null
  for (const id of wanted) {
    const range = data.ranges.find((r) => lower(r.rangeID) === lower(id))
    if (!range) continue
    const vms = normalizeLudusRangeVms(range).map((vm) => ({
      proxmoxId: vm.proxmoxId,
      name: vm.name,
      ip: vm.ip,
      ...classifyLudusVmForExercise({ name: vm.name, ip: vm.ip ?? undefined }),
    }))
    const { detectedRanges } = detectControlZoneRanges(
      [{ rangeId: range.rangeID, name: range.name || range.rangeID, rangeNumber: range.rangeNumber ?? 0, rangeState: range.rangeState || "UNKNOWN", vms }],
      linked,
    )
    if (detectedRanges.length > 0) throw new Error(controlZoneMessage(range.rangeID))
    const holder = knownRangeHolder(data, range) ?? (await grantedHolder(apiKey, range.rangeID, data.users))
    if (holder) throw new Error(holderMessage(range.rangeID, holder))
    viaGroup ??= await groupHolders(apiKey, wanted, new Map(data.users.filter(isOrdinaryUser).map((u) => [lower(u.userID), u.userID])))
    const grouped = viaGroup.get(lower(range.rangeID))
    if (grouped) throw new Error(holderMessage(range.rangeID, `${grouped.user} (through group ${grouped.group})`))
  }
}
