import "server-only"

import type { RangeObject, VMObject } from "@/lib/core/types"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { fetchLudusRangeSafely } from "@/lib/ludus/ludus-range-fetch"

export interface LudusRangeVm {
  proxmoxId: number
  ludusId: number | null
  name: string
  ip: string | null
  os: string | undefined
  poweredOn: boolean | null
}

export interface PresentLudusRange {
  state: "present"
  range: RangeObject
  /** Every VM except the range router. */
  vms: LudusRangeVm[]
  /** Ludus returned as many VMs as it says the range has, so an absent VM is really gone. */
  complete: boolean
}

export type LudusRangeRead =
  | PresentLudusRange
  | { state: "missing" }
  /** Ludus did not answer, or refused. This says nothing about whether the range exists. */
  | { state: "unknown"; error: string }

/**
 * Only Ludus saying the range itself is not there counts as missing. A bare 404 can also come from
 * a proxy or an unknown route, and a 403 from a key that may not read the range.
 */
export function isRangeMissingAnswer(status: number, error: string | null | undefined): boolean {
  return status === 404 && /not in database|\brange\b.*\bnot found\b/i.test(error ?? "")
}

export function normalizeLudusRangeVms(range: RangeObject): LudusRangeVm[] {
  const raw: VMObject[] = Array.isArray(range.VMs) ? range.VMs : Array.isArray(range.vms) ? range.vms : []
  const out: LudusRangeVm[] = []
  for (const vm of raw) {
    const ext = vm as VMObject & { vmid?: number; os?: string }
    const name = (vm.name || vm.vmName || "").trim()
    if (!name || isLudusRangeRouterVmName(name)) continue
    const proxmoxId = Number(vm.proxmoxID ?? ext.vmid)
    if (!Number.isInteger(proxmoxId) || proxmoxId <= 0) continue
    const ip = typeof vm.ip === "string" ? vm.ip.trim() : ""
    out.push({
      proxmoxId,
      ludusId: typeof vm.ID === "number" ? vm.ID : null,
      name,
      ip: ip && ip.toLowerCase() !== "null" ? ip : null,
      os: ext.os,
      poweredOn: typeof vm.poweredOn === "boolean" ? vm.poweredOn : null,
    })
  }
  return out
}

export async function readLudusRange(apiKey: string, rangeId: string): Promise<LudusRangeRead> {
  const id = rangeId.trim()
  const res = await fetchLudusRangeSafely(`/range?rangeID=${encodeURIComponent(id)}`, {
    apiKey,
    bypassFreshCache: true,
    timeout: 20_000,
  }).catch((err: unknown) => ({
    data: undefined,
    error: err instanceof Error ? err.message : String(err),
    status: 0,
  }))
  if (isRangeMissingAnswer(res.status, res.error)) return { state: "missing" }
  if (res.error || res.status >= 400 || !res.data || typeof res.data !== "object") {
    return { state: "unknown", error: res.error || `Ludus could not read range ${id} (HTTP ${res.status}).` }
  }
  const range = res.data as RangeObject
  const returned = Array.isArray(range.VMs) ? range.VMs.length : Array.isArray(range.vms) ? range.vms.length : 0
  const expected = typeof range.numberOfVMs === "number" ? range.numberOfVMs : 0
  return { state: "present", range, vms: normalizeLudusRangeVms(range), complete: returned >= expected }
}
