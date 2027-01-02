import "server-only"

import { createHash } from "crypto"
import { onInvalidation } from "@/lib/core/process-invalidation"
import type { RangeAccessEntry } from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import { ludusRequest } from "@/lib/ludus/ludus-client"

/** Upper bound for access revoked outside LUX. Writes through LUX clear the cache at once. */
export const RANGE_ACCESS_TTL_MS = 45_000
const MAX_ENTRIES = 256

type AccessState = {
  generation: number
  entries: Map<string, { at: number; ids: ReadonlySet<string> }>
  inflight: Map<string, Promise<ReadonlySet<string> | null>>
}

const g = globalThis as typeof globalThis & { __luxRangeAccessCache?: AccessState }
const state = (g.__luxRangeAccessCache ??= { generation: 0, entries: new Map(), inflight: new Map() })

export function clearRangeAccessCache(): void {
  state.generation++
  state.entries.clear()
  state.inflight.clear()
}

onInvalidation("ludus-write", "range-access", clearRangeAccessCache)

function partition(apiKey: string): string {
  // codeql[js/insufficient-password-hash] cache partition, not a stored password
  return createHash("sha256").update(apiKey).digest("hex")
}

async function load(apiKey: string, key: string): Promise<ReadonlySet<string> | null> {
  const pending = state.inflight.get(key)
  if (pending) return pending
  const generation = state.generation
  const work = (async () => {
    const result = await ludusRequest<unknown>("/ranges/accessible", { apiKey })
    if (result.error || result.data == null) return null
    const ids = new Set<string>()
    for (const entry of extractArray<RangeAccessEntry>(result.data)) {
      const id = entry.rangeID?.trim()
      if (id) ids.add(id)
    }
    if (generation === state.generation) {
      state.entries.delete(key)
      state.entries.set(key, { at: Date.now(), ids })
      if (state.entries.size > MAX_ENTRIES) {
        const oldest = state.entries.keys().next().value
        if (oldest !== undefined) state.entries.delete(oldest)
      }
    }
    return ids
  })().finally(() => {
    if (state.inflight.get(key) === work) state.inflight.delete(key)
  })
  state.inflight.set(key, work)
  return work
}

/**
 * Range ids this API key may see, including group shares. Null means the check
 * failed. Only for read-only polling: a cached answer is reused briefly, and a
 * requested id it lacks is checked again so new access works immediately.
 */
export async function cachedAccessibleRangeIds(
  apiKey: string,
  wanted: readonly string[] = [],
): Promise<ReadonlySet<string> | null> {
  const key = partition(apiKey)
  const hit = state.entries.get(key)
  if (hit && Date.now() - hit.at < RANGE_ACCESS_TTL_MS && wanted.every((id) => hit.ids.has(id))) {
    return hit.ids
  }
  state.entries.delete(key)
  return load(apiKey, key)
}
