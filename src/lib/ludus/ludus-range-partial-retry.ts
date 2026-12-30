import type { RangeObject, VMObject } from "@/lib/core/types"
import { dedupeVMs, mergeVmUnionPreferNext } from "@/lib/ui/dashboard-vm-merge"

const SKIP_RETRY_STATES = new Set(["DESTROYING", "NEVER DEPLOYED", "DEPLOYING", "ERROR"])

function extractRangeVms(range: RangeObject): VMObject[] {
  const raw = range.VMs || (range as RangeObject & { vms?: VMObject[] }).vms
  return Array.isArray(raw) ? raw : []
}

/**
 * Returns true when a Ludus `GET /range` payload appears to have dropped VMs
 * relative to `numberOfVMs` (e.g. a transient Proxmox guest-agent/inventory blip).
 */
export function shouldRetryPartialRangeVms(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const range = payload as RangeObject
  const expected = typeof range.numberOfVMs === "number" && Number.isFinite(range.numberOfVMs)
    ? range.numberOfVMs
    : 0
  if (expected <= 0) return false
  const state = (range.rangeState || "").toString().trim().toUpperCase()
  if (SKIP_RETRY_STATES.has(state)) return false
  const listed = dedupeVMs(extractRangeVms(range))
  return listed.length < expected
}

/**
 * Union-merge two `GET /range` payloads for the same range so a transient drop
 * on either poll does not hide live VMs from the dashboard.
 *
 * Rows from `retryPayload` win on matching identity; rows present only in
 * `firstPayload` are preserved when `retryPayload` is still below `numberOfVMs`.
 */
export function mergePartialRangePayloads(firstPayload: unknown, retryPayload: unknown): unknown {
  if (!retryPayload || typeof retryPayload !== "object" || Array.isArray(retryPayload)) {
    return firstPayload
  }
  if (!firstPayload || typeof firstPayload !== "object" || Array.isArray(firstPayload)) {
    return retryPayload
  }
  const first = firstPayload as RangeObject
  const retry = retryPayload as RangeObject
  const firstVms = dedupeVMs(extractRangeVms(first))
  const retryVms = dedupeVMs(extractRangeVms(retry))
  const expected = typeof retry.numberOfVMs === "number" && Number.isFinite(retry.numberOfVMs)
    ? retry.numberOfVMs
    : typeof first.numberOfVMs === "number" && Number.isFinite(first.numberOfVMs)
      ? first.numberOfVMs
      : 0

  const mergedVms =
    expected > 0 && retryVms.length >= expected
      ? retryVms
      : mergeVmUnionPreferNext(firstVms, retryVms)

  return {
    ...retry,
    VMs: mergedVms,
  }
}
