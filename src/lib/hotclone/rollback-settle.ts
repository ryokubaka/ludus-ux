/** Asks the host whether the clone job behind a failed rollback is over, and records a positive answer. */
import "server-only"
import { hostOps } from "@/lib/hotclone/host-ops"
import { saveJobState, type UnresolvedRollback } from "@/lib/hotclone/store"
import type { HotcloneRollbackLeftovers } from "@/lib/hotclone/types"

const ASK_EVERY_MS = 15_000
const g = globalThis as typeof globalThis & { __luxHotcloneSettleAskedAt?: Map<string, number> }

export async function settleRollback(job: Pick<UnresolvedRollback, "jobId" | "hostJobUuid" | "hostJobEnded">): Promise<void> {
  if (job.hostJobEnded) return
  const askedAt = (g.__luxHotcloneSettleAskedAt ??= new Map())
  if (Date.now() - (askedAt.get(job.jobId) ?? 0) < ASK_EVERY_MS) return
  askedAt.set(job.jobId, Date.now())
  try {
    const { state } = await hostOps.cloneStatus(job.hostJobUuid, 0)
    if (state !== "done" && state !== "missing") return
    saveJobState<HotcloneRollbackLeftovers>(job.jobId, (now) => ({ ...now, hostJobEndedAt: now.hostJobEndedAt ?? Date.now() }))
    askedAt.delete(job.jobId)
  } catch {
    // No answer. The job stays unresolved and the next request asks again.
  }
}
