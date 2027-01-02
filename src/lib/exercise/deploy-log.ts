import "server-only"

import type { LogHistoryDetail, LogHistoryEntry } from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import { parseDeployFailures, type SlotDeployReport } from "@/lib/exercise/deploy-failures"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { DEPLOY_ABORTED_MESSAGE, DEPLOY_FAILED_MESSAGE } from "@/lib/exercise/slot-lifecycle"
import type { ExerciseSlot } from "@/lib/exercise/types"
import { getJob } from "@/lib/hotclone/store"
import { omitBlankLogLines } from "@/lib/logs/log-line-timestamp"
import { splitLogText } from "@/lib/logs/strip-ansi"
import { ludusRequest } from "@/lib/ludus/ludus-client"

const EXCERPT_LINES = 80
const FAILED_STATUS = /fail|error|abort/i

function toTime(value: string | null | undefined): number | null {
  const time = value ? new Date(value).getTime() : Number.NaN
  // Ludus reports year 1 for a deploy that has not ended.
  return Number.isFinite(time) && time > 0 ? time : null
}

/** The last failed deploy of a team's range: when it ran and which hosts and tasks stopped it. */
export async function readSlotDeployReport(slot: ExerciseSlot): Promise<SlotDeployReport> {
  const report: SlotDeployReport = { rangeId: slot.rangeId, deploy: null, failures: [], excerpt: [], note: null }

  const job = slot.hotcloneJobId ? getJob(slot.hotcloneJobId) : null
  if (job && FAILED_STATUS.test(job.status)) {
    report.deploy = { status: job.status, startedAt: job.startedAt ?? job.createdAt, endedAt: job.endedAt ?? null }
    report.failures = [
      { host: "", task: job.step || null, message: job.error || "Hot Clone deploy did not succeed.", unreachable: false },
    ]
    return report
  }

  const apiKey = resolveExerciseLudusApiKey()
  if (!apiKey) {
    report.note = "Set a Ludus API key for the exercise in Settings to read deploy logs."
    return report
  }
  const query = `rangeID=${encodeURIComponent(slot.rangeId)}`
  const history = await ludusRequest<unknown>(`/range/logs/history?${query}`, { apiKey })
  const entries = extractArray<LogHistoryEntry>(history.data).sort(
    (a, b) => new Date(b.start).getTime() - new Date(a.start).getTime(),
  )
  const entry = entries.find((e) => FAILED_STATUS.test(e.status)) ?? entries[0]

  let log = ""
  if (entry) {
    report.deploy = { status: entry.status, startedAt: toTime(entry.start), endedAt: toTime(entry.end) }
    const detail = await ludusRequest<LogHistoryDetail>(
      `/range/logs/history/${encodeURIComponent(entry.id)}?${query}`,
      { apiKey },
    )
    log = detail.data?.result ?? ""
  }
  if (!log) {
    const current = await ludusRequest<{ result?: string }>(`/range/logs?${query}`, { apiKey })
    log = current.data?.result ?? ""
    if (!log) {
      report.note = current.error || history.error || `Ludus has no deploy log for ${slot.rangeId}.`
      return report
    }
  }
  if (slot.lastError && slot.lastError !== DEPLOY_FAILED_MESSAGE && slot.lastError !== DEPLOY_ABORTED_MESSAGE) {
    report.note = "The problem above was not reported by this deploy. It is shown in case it helps."
  }
  report.failures = parseDeployFailures(log)
  report.excerpt = omitBlankLogLines(splitLogText(log)).slice(-EXCERPT_LINES)
  return report
}
