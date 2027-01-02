import "server-only"

import { readLudusRange } from "@/lib/exercise/range-read"
import { sharedRead } from "@/lib/exercise/shared-read"
import { listAllExerciseRangeIds } from "@/lib/exercise/store"
import { cachedAccessibleRangeIds } from "@/lib/session/range-access-cache"

const empty = sharedRead<boolean>(60_000)

async function neverDeployed(apiKey: string, rangeId: string): Promise<boolean> {
  const read = await readLudusRange(apiKey, rangeId)
  if (read.state !== "present") return false
  return read.vms.length === 0 && /never deployed/i.test(String(read.range.rangeState ?? ""))
}

/**
 * Whether an exercise member has no range of their own to manage. Ludus gives some users an
 * empty default range, which does not count. When Ludus cannot say, the answer is no.
 */
export async function isExerciseOnlyUser(apiKey: string | null | undefined): Promise<boolean> {
  const key = (apiKey || "").trim()
  if (!key) return false
  try {
    const ids = await cachedAccessibleRangeIds(key)
    if (!ids) return false
    const exercise = new Set([...listAllExerciseRangeIds()].map((id) => id.toUpperCase()))
    const own = [...ids].filter((id) => !exercise.has(id.toUpperCase()))
    if (own.length === 0) return true
    if (own.length > 1) return false
    return await empty.get(own[0]!, () => neverDeployed(key, own[0]!))
  } catch {
    return false
  }
}
