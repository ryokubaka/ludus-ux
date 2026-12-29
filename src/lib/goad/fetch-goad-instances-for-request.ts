import type { NextRequest } from "next/server"
import { listGoadInstancesResult, isGoadConfigured } from "@/lib/goad/goad-ssh"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { ludusGet } from "@/lib/ludus/ludus-client"
import type { GoadInstance, RangeObject } from "@/lib/core/types"
import { getAllInstanceRangesLocal } from "@/lib/goad/goad-instance-range-store"
import type { ResolvedSession } from "@/lib/session/session"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"

export interface GoadInstancesTimings {
  /** Time spent in the GOAD SSH listing (including cache hits). */
  sshMs: number
  /** Time spent in the Ludus range lookup. */
  upstreamMs: number
}

export type GoadInstancesForRequestResult =
  | { configured: false; message: string }
  | { configured: true; instances: GoadInstance[]; error?: string; timings?: GoadInstancesTimings }

/**
 * Shared logic for `/api/goad/instances` and `/api/goad/by-range`: list GOAD
 * workspaces visible to the session, enriched with Ludus `rangeID` the same
 * way as the instances API.
 */
export async function fetchGoadInstancesForRequest(
  request: NextRequest,
  session: ResolvedSession | null,
): Promise<GoadInstancesForRequestResult> {
  if (!isGoadConfigured()) {
    return {
      configured: false,
      message: "GOAD SSH not configured. Set LUDUS_SSH_HOST in your environment.",
    }
  }

  const { apiKey: impersonateApiKey, ludusUserId, sshLogin, ludusPrincipal } = session
    ? await resolveAdminImpersonationFromRequest(session, request)
    : { apiKey: null, ludusUserId: null, sshLogin: null, ludusPrincipal: null }

  const creds = (!impersonateApiKey && session?.sshPassword)
    ? { username: session.username, password: session.sshPassword }
    : undefined
  const effectiveApiKey = impersonateApiKey || session?.apiKey || ""

  /** Ludus range.userID (alphanumeric), not POSIX. */
  const viewAsLudusUserKey = impersonateApiKey
    ? (ludusUserId || ludusPrincipal || "").toLowerCase()
    : ((session?.username ?? "").toLowerCase())
  /** GOAD workspace __owner__, sudo, POSIX. */
  const viewAsSshOwner = impersonateApiKey
    ? (sshLogin || ludusPrincipal || "")
    : (session?.username ?? "")

  let timings: GoadInstancesTimings | undefined
  try {
    const sshStart = performance.now()
    const listedPromise = listGoadInstancesResult(creds).then((value) => ({
      value,
      ms: performance.now() - sshStart,
    }))
    const upstreamStart = performance.now()
    const rangesPromise = ludusGet<RangeObject[]>("/range/all", { apiKey: effectiveApiKey })
      .catch(() => ({
        data: undefined,
        error: "could not fetch ranges",
        status: 0,
      }))
      .then((value) => ({ value, ms: performance.now() - upstreamStart }))
    const [listedTimed, rangesTimed] = await Promise.all([listedPromise, rangesPromise])
    const listed = listedTimed.value
    const rangesResult = rangesTimed.value
    timings = {
      sshMs: listedTimed.ms,
      upstreamMs: rangesTimed.ms,
    }

    if (!listed.ok) {
      return { configured: true, instances: [], error: listed.error, timings }
    }

    const allInstances = listed.instances

    const rangeNumToId = new Map<number, string>()
    const userToRangeIds = new Map<string, string[]>()
    if (rangesResult.data && Array.isArray(rangesResult.data)) {
      for (const r of rangesResult.data) {
        if (r.rangeNumber != null && r.rangeID) {
          rangeNumToId.set(r.rangeNumber, r.rangeID)
        }
        if (r.userID && r.rangeID) {
          const key = r.userID.toLowerCase()
          const existing = userToRangeIds.get(key) ?? []
          if (!existing.includes(r.rangeID)) existing.push(r.rangeID)
          userToRangeIds.set(key, existing)
        }
      }
    }

    const localRangeMap = getAllInstanceRangesLocal()

    const enriched = allInstances.map((inst) => {
      const localRangeId = localRangeMap.get(inst.instanceId)
      if (localRangeId) return { ...inst, ludusRangeId: localRangeId }

      if (inst.ludusRangeId) return inst

      if (inst.ipRange) {
        const parts = inst.ipRange.split(".")
        const rangeNum = parseInt(parts[1] ?? "", 10)
        if (!isNaN(rangeNum)) {
          const ludusRangeId = rangeNumToId.get(rangeNum)
          if (ludusRangeId) return { ...inst, ludusRangeId }
        }
      }

      return inst
    })

    const adminViewParam = request.nextUrl.searchParams.get("adminView") === "1"
    const isAdminGlobalView = Boolean(session)
      && (!impersonateApiKey || adminViewParam)
      && await liveSessionIsAdmin(session!)

    const myRangeIds = new Set(userToRangeIds.get(viewAsLudusUserKey) ?? [])

    const instances = isAdminGlobalView
      ? enriched
      : enriched.filter((i) => {
          if (!viewAsSshOwner) return true
          if (!i.ownerUserId || i.ownerUserId === viewAsSshOwner) return true
          if (i.ludusRangeId && myRangeIds.has(i.ludusRangeId)) return true
          return false
        })

    return { configured: true, instances, timings }
  } catch (err) {
    return {
      configured: true,
      instances: [],
      error: `Failed to list GOAD instances: ${(err as Error).message}`,
      ...(timings ? { timings } : {}),
    }
  }
}
