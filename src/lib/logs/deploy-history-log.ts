import { correlateHistoryEntries, type GoadTaskForCorrelation } from "@/lib/goad/goad-deploy-history-correlation"
import { fetchGoadTaskLogLines } from "@/lib/goad/goad-task-lines"
import { stampHistoryWithRecordedClock } from "@/lib/logs/deploy-log-clock"
import { omitBlankLogLines } from "@/lib/logs/log-line-timestamp"
import { splitLogText } from "@/lib/logs/strip-ansi"
import type { LogHistoryEntry } from "@/lib/core/types"
import { getImpersonationHeaders, ludusApi } from "@/lib/ui/api"

/** Deploys and GOAD task shown together when one history row is opened. */
export function resolveDeployHistoryRow(
  logId: string,
  entries: LogHistoryEntry[],
  tasks: GoadTaskForCorrelation[],
): { deployIds: string[]; goadTaskId: string | null } {
  const row = correlateHistoryEntries(entries, tasks).find(
    (c) => c.deployEntry?.id === logId || c.mergedBatchDeploys?.some((d) => d.id === logId),
  )
  const batch = row?.mergedBatchDeploys ?? []
  return {
    deployIds:
      batch.length > 0
        ? [...batch].sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime()).map((d) => d.id)
        : [logId],
    goadTaskId: row?.goadTask?.id ?? null,
  }
}

/** Stored log for one history row: every deploy in the batch, then the GOAD task. */
export async function loadDeployHistoryLines({
  rangeId,
  deployIds,
  goadTaskId,
}: {
  rangeId: string
  deployIds: string[]
  goadTaskId: string | null
}): Promise<{ lines: string[]; error: string | null }> {
  const lines: string[] = []
  let error: string | null = null
  for (const id of deployIds) {
    const result = await ludusApi.getRangeLogHistoryById(id, rangeId)
    if (result.data?.result) {
      if (deployIds.length > 1) lines.push(`--- Ludus range deploy ${id} ---`)
      const raw = omitBlankLogLines(splitLogText(result.data.result))
      lines.push(...(await stampHistoryWithRecordedClock(rangeId, raw, result.data.start, result.data.end)))
    } else if (result.error && deployIds.length === 1) {
      error = result.error
    }
  }
  if (goadTaskId) {
    const goadLines = await fetchGoadTaskLogLines(goadTaskId, getImpersonationHeaders())
    if (goadLines.length > 0) {
      if (lines.length > 0) lines.push("")
      lines.push("--- GOAD ---", ...goadLines)
    }
  }
  return { lines, error }
}
