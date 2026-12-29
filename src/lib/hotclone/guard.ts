/**
 * Deletion and mutation guard for Hot Clone sources and busy targets (spec §3.4, §5.6).
 * Decides from SQLite only, synchronously.
 */
import "server-only"
import { getActiveJobForTarget, getSourceByRangeId, listUnresolvedRollbacks } from "@/lib/hotclone/store"
import type { HotcloneSourceStatus } from "@/lib/hotclone/types"

export type HotcloneGuardAction =
  | "delete_range" | "delete_vms" | "destroy_vm" | "deploy"
  | "set_config" | "testing_start" | "goad_action" | "goad_delete"

export type HotcloneGuardResult =
  | { allowed: true }
  | { allowed: false; status: 409; code: "source_protected" | "target_busy"; error: string }

const ALLOWED: HotcloneGuardResult = { allowed: true }

const DESTRUCTIVE: ReadonlySet<HotcloneGuardAction> = new Set(["delete_range", "delete_vms", "destroy_vm", "goad_delete"])
/** A source in these states may be redeployed or reconfigured, so an admin can repair a failed build. */
const REPAIRABLE: ReadonlySet<HotcloneSourceStatus> = new Set(["deploying", "error", "degraded"])

export function hotcloneRangeGuard(rangeId: string, action: HotcloneGuardAction): HotcloneGuardResult {
  const id = rangeId.trim()
  if (!id) return ALLOWED
  const source = getSourceByRangeId(id)
  if (source) {
    if (DESTRUCTIVE.has(action)) {
      return {
        allowed: false,
        status: 409,
        code: "source_protected",
        error: `${id} is a Hot Clone source. Delete it from Administration → Hot Clones.`,
      }
    }
    if (!REPAIRABLE.has(source.status)) {
      return {
        allowed: false,
        status: 409,
        code: "source_protected",
        error: `${id} is a Hot Clone source and cannot change while it is ready. Use Rebuild.`,
      }
    }
  }
  if (getActiveJobForTarget(id)) {
    return { allowed: false, status: 409, code: "target_busy", error: `A Hot Clone deploy is running for ${id}.` }
  }
  const unsettled = listUnresolvedRollbacks(id).find((job) => !job.hostJobEnded)
  if (unsettled) {
    // Ask the host in the background, so a retry passes once the clone job is over.
    void import("@/lib/hotclone/rollback-settle").then((m) => m.settleRollback(unsettled)).catch(() => {})
    return {
      allowed: false,
      status: 409,
      code: "target_busy",
      error: `The rollback of a Hot Clone job for ${id} failed, and its clone job on the Ludus host may still be running. LUX is checking the host now. Try again in a minute.`,
    }
  }
  return ALLOWED
}

/** Maps a Ludus call to a guard action. A call the table in §5.6 does not list is allowed. */
export function hotcloneGuardForLudusProxy(method: string, basePath: string, query: URLSearchParams): HotcloneGuardResult {
  const m = method.toUpperCase()
  const p = `/${basePath.split("?")[0]!.replace(/^\/+/, "").replace(/\/+$/, "")}`
  const rangeId = query.get("rangeID")?.trim() ?? ""

  if (m === "DELETE") {
    if (p === "/range") return rangeId ? hotcloneRangeGuard(rangeId, "delete_range") : ALLOWED
    const vms = p.match(/^\/range\/([^/]+)\/vms$/)
    if (vms) return hotcloneRangeGuard(safeDecode(vms[1]!), "delete_vms")
    if (/^\/vm\/[^/]+$/.test(p)) return rangeId ? hotcloneRangeGuard(rangeId, "destroy_vm") : ALLOWED
    return ALLOWED
  }
  if (m === "POST" && p === "/range/deploy") return rangeId ? hotcloneRangeGuard(rangeId, "deploy") : ALLOWED
  if (m === "PUT" && p === "/range/config") return rangeId ? hotcloneRangeGuard(rangeId, "set_config") : ALLOWED
  if (m === "PUT" && p === "/testing/start") return rangeId ? hotcloneRangeGuard(rangeId, "testing_start") : ALLOWED
  return ALLOWED
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}
