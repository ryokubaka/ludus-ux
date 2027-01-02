import "server-only"

import { JobCancelled, type JobContext } from "@/lib/exercise/platform/jobs"
import { readLudusRange } from "@/lib/exercise/range-read"
import { readRangeLogsTail } from "@/lib/hotclone/ludus-range"

export const partialDeployTiming = { pollMs: 10_000, graceMs: 90_000, maxMs: 3 * 60 * 60_000 }

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Wait for a deploy requested at `requestedAt`. Throws with the Ansible failure. */
export async function awaitPartialDeploy(
  ctx: Pick<JobContext<unknown>, "cancelled">,
  apiKey: string,
  rangeId: string,
  requestedAt: number,
  progress: (detail: string) => void,
): Promise<void> {
  let sawRunning = false
  while (Date.now() - requestedAt < partialDeployTiming.maxMs) {
    if (ctx.cancelled()) throw new JobCancelled()
    const read = await readLudusRange(apiKey, rangeId)
    if (read.state === "missing") throw new Error(`Range ${rangeId} no longer exists.`)
    if (read.state === "present") {
      const state = String(read.range.rangeState ?? "").toUpperCase()
      const minutes = Math.floor((Date.now() - requestedAt) / 60_000)
      if (state === "DEPLOYING" || state === "WAITING") {
        sawRunning = true
        progress(`Ludus is deploying (${minutes} min).`)
      } else if (state) {
        const last = Date.parse(String(read.range.lastDeployment ?? ""))
        // Right after the request, Ludus can still report the previous deploy.
        if (sawRunning || (Number.isFinite(last) && last >= requestedAt - 5_000) || Date.now() - requestedAt >= partialDeployTiming.graceMs) {
          if (state === "SUCCESS") return
          if (state === "ABORTED") throw new Error("The deploy was aborted on Ludus.")
          const { summary } = await readRangeLogsTail(apiKey, rangeId)
          throw new Error(`The deploy failed on Ludus${summary ? `: ${summary}` : "."}`)
        }
      }
    }
    await sleep(partialDeployTiming.pollMs)
  }
  throw new Error(`The deploy of ${rangeId} did not finish in ${Math.round(partialDeployTiming.maxMs / 3_600_000)} hours.`)
}
