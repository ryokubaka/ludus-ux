import "server-only"

import { onInvalidation } from "@/lib/core/process-invalidation"
import type { RangeObject, VMObject } from "@/lib/core/types"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { registerLudusSwrInvalidator } from "@/lib/ludus/ludus-cache-revalidate"
import {
  mergePartialRangePayloads,
  shouldRetryPartialRangeVms,
} from "@/lib/ludus/ludus-range-partial-retry"
import { dedupeVMs } from "@/lib/ui/dashboard-vm-merge"

type LudusRangeResult = Awaited<ReturnType<typeof ludusRequest<unknown>>>

interface CachedRangeEntry {
  result: LudusRangeResult
  /** Timestamp when Ludus independently returned a complete VM snapshot (never extended by fallback merges). */
  verifiedCompleteAt: number
}

const FRESH_COMPLETE_TTL_MS = 2_000
const LAST_COMPLETE_FALLBACK_TTL_MS = 30_000
const RETRY_DELAY_MS = 350
const MAX_PARTIAL_RETRIES = 2
const MAX_CACHE_ENTRIES = 128
/** Consecutive retried reads that must agree before a short list counts as stable. */
const STABLE_SHORT_READS = 2
/** How long a stable short list skips retries before they run again. */
const STABLE_SHORT_TTL_MS = 5 * 60_000

let invalidationGeneration = 0
let nextApiKeySlot = 1
const apiKeySlotByValue = new Map<string, number>()
const inFlightByKey = new Map<string, Promise<LudusRangeResult>>()
const recentCompleteByKey = new Map<string, CachedRangeEntry>()
const shortByKey = new Map<string, { signature: string; reads: number; at: number }>()

registerLudusSwrInvalidator((resource) => {
  if (resource === "ranges") {
    clearLudusRangeFetchCache()
  }
})

export function clearLudusRangeFetchCache(): void {
  invalidationGeneration++
  recentCompleteByKey.clear()
  shortByKey.clear()
  inFlightByKey.clear()
  apiKeySlotByValue.clear()
}

onInvalidation("ludus-write", clearLudusRangeFetchCache)

/**
 * Assign an opaque in-process numeric slot ID to each API key so in-memory
 * flight/cache keys never embed raw keys and never hash credentials.
 */
function partitionKeyPart(value: string): string {
  const existing = apiKeySlotByValue.get(value)
  if (existing !== undefined) return `k${existing}`
  const id = nextApiKeySlot++
  apiKeySlotByValue.set(value, id)
  while (apiKeySlotByValue.size > MAX_CACHE_ENTRIES) {
    const oldest = apiKeySlotByValue.keys().next().value
    if (oldest === undefined) break
    apiKeySlotByValue.delete(oldest)
  }
  return `k${id}`
}

function extractRangeVms(range: RangeObject): VMObject[] {
  const raw = range.VMs || (range as RangeObject & { vms?: VMObject[] }).vms
  return Array.isArray(raw) ? raw : []
}

function normalizeRangePayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload
  const range = payload as RangeObject
  if (!Array.isArray(range.VMs) && !Array.isArray((range as RangeObject & { vms?: VMObject[] }).vms)) {
    return payload
  }
  const deduped = dedupeVMs(extractRangeVms(range))
  return {
    ...range,
    VMs: deduped,
  }
}

function isCompleteRangePayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const range = payload as RangeObject
  const expected =
    typeof range.numberOfVMs === "number" && Number.isFinite(range.numberOfVMs)
      ? range.numberOfVMs
      : 0
  if (expected <= 0) return true
  return dedupeVMs(extractRangeVms(range)).length >= expected
}

function buildRangeFlightKey(
  path: string,
  opts: {
    apiKey: string
    useAdminEndpoint?: boolean
    userOverride?: string
  },
): string {
  const normalizedPath = path.trim()
  return [
    partitionKeyPart(opts.apiKey),
    opts.useAdminEndpoint ? "admin" : "user",
    opts.userOverride?.trim() || "",
    normalizedPath,
  ].join("|")
}

function storeCompleteEntry(key: string, entry: CachedRangeEntry): void {
  recentCompleteByKey.delete(key)
  recentCompleteByKey.set(key, entry)
  while (recentCompleteByKey.size > MAX_CACHE_ENTRIES) {
    const oldestKey = recentCompleteByKey.keys().next().value
    if (oldestKey === undefined) break
    recentCompleteByKey.delete(oldestKey)
  }
}

function shortSignature(payload: unknown): string {
  const range = payload as RangeObject
  const vms = extractRangeVms(range).map((vm) => `${vm.proxmoxID ?? ""}:${vm.name ?? ""}`).sort()
  return JSON.stringify([range.rangeID, range.rangeState, range.numberOfVMs, vms])
}

function isStableShort(key: string, payload: unknown, now: number): boolean {
  const seen = shortByKey.get(key)
  return !!seen && seen.reads >= STABLE_SHORT_READS && now - seen.at < STABLE_SHORT_TTL_MS &&
    seen.signature === shortSignature(payload)
}

function noteShort(key: string, payload: unknown, now: number): void {
  const signature = shortSignature(payload)
  const seen = shortByKey.get(key)
  const reads = seen && seen.signature === signature ? seen.reads + 1 : 1
  shortByKey.delete(key)
  shortByKey.set(key, { signature, reads, at: now })
  if (shortByKey.size > MAX_CACHE_ENTRIES) {
    const oldest = shortByKey.keys().next().value
    if (oldest !== undefined) shortByKey.delete(oldest)
  }
}

/**
 * Single-flight, deduplicated, retry-hardened `GET /range` fetcher.
 *
 * Ludus v2 `GET /range` can drop VMs (or return duplicated VM rows) when
 * concurrent requests hit the same range at once (e.g. SSR prefetch,
 * dashboard poll, and `/api/range/pb-status` fallback firing together).
 * Coalescing in-flight reads per range + retrying sequentially eliminates
 * the concurrent slice race and keeps VM lists stable on first paint.
 */
export async function fetchLudusRangeSafely(
  path: string,
  opts: {
    apiKey: string
    useAdminEndpoint?: boolean
    userOverride?: string
    timeout?: number
    /** Custom fetcher for unit testing. */
    requestFn?: typeof ludusRequest
    /** Delay between sequential partial-VM retries (default 350ms). */
    retryDelayMs?: number
    /** Bypass the 2s fresh cache (still deduplicates in-flight reads). */
    bypassFreshCache?: boolean
    /** Custom clock for deterministic unit testing. */
    nowFn?: () => number
  },
): Promise<LudusRangeResult> {
  const key = buildRangeFlightKey(path, opts)
  const nowFn = opts.nowFn ?? Date.now
  const now = nowFn()

  if (!opts.bypassFreshCache) {
    const cached = recentCompleteByKey.get(key)
    if (cached && now - cached.verifiedCompleteAt < FRESH_COMPLETE_TTL_MS) {
      return cached.result
    }
  }

  const existing = inFlightByKey.get(key)
  if (existing) return existing

  const req = opts.requestFn ?? ludusRequest
  const delayMs = opts.retryDelayMs ?? RETRY_DELAY_MS
  const startGeneration = invalidationGeneration

  const work: Promise<LudusRangeResult> = (async (): Promise<LudusRangeResult> => {
    const first = await req<unknown>(path, {
      method: "GET",
      apiKey: opts.apiKey,
      useAdminEndpoint: opts.useAdminEndpoint,
      userOverride: opts.userOverride,
      timeout: opts.timeout,
    })
    if (first.error || !first.data) {
      return first
    }

    let payload = normalizeRangePayload(first.data)
    const firstPayload = payload
    // `numberOfVMs` can stay above the real count. Stop retrying a list that keeps coming back the same.
    const stableShort = shouldRetryPartialRangeVms(payload) && isStableShort(key, payload, nowFn())
    let retriesAgreed = true
    for (let attempt = 0; !stableShort && attempt < MAX_PARTIAL_RETRIES && shouldRetryPartialRangeVms(payload); attempt++) {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs))
      }
      const retry = await req<unknown>(path, {
        method: "GET",
        apiKey: opts.apiKey,
        useAdminEndpoint: opts.useAdminEndpoint,
        userOverride: opts.userOverride,
        timeout: opts.timeout ? Math.min(opts.timeout, 10_000) : 10_000,
      }).catch(() => null)
      if (retry && !retry.error && retry.data) {
        if (shortSignature(normalizeRangePayload(retry.data)) !== shortSignature(firstPayload)) retriesAgreed = false
        payload = normalizeRangePayload(mergePartialRangePayloads(payload, retry.data))
      } else {
        retriesAgreed = false
      }
    }

    const independentlyComplete = isCompleteRangePayload(payload)
    if (invalidationGeneration === startGeneration && !stableShort) {
      if (retriesAgreed && shouldRetryPartialRangeVms(payload)) noteShort(key, payload, nowFn())
      else shortByKey.delete(key)
    }
    let usedHistoricalFallback = false

    // If Ludus still returned fewer VMs than `numberOfVMs` after retries, merge
    // against a recently independently verified complete snapshot so live VMs
    // don't flicker out — without extending the original verification timestamp.
    if (!independentlyComplete && shouldRetryPartialRangeVms(payload)) {
      const prevComplete = recentCompleteByKey.get(key)
      if (
        prevComplete &&
        nowFn() - prevComplete.verifiedCompleteAt < LAST_COMPLETE_FALLBACK_TTL_MS &&
        prevComplete.result.data
      ) {
        payload = normalizeRangePayload(mergePartialRangePayloads(prevComplete.result.data, payload))
        usedHistoricalFallback = true
      } else if (prevComplete && nowFn() - prevComplete.verifiedCompleteAt >= LAST_COMPLETE_FALLBACK_TTL_MS) {
        recentCompleteByKey.delete(key)
      }
    }

    const finalResult: LudusRangeResult = {
      ...first,
      data: payload,
    }

    // Only publish into the cache if no invalidation occurred while this request
    // was in flight AND Ludus independently confirmed a complete VM list.
    if (invalidationGeneration === startGeneration && independentlyComplete && !usedHistoricalFallback) {
      storeCompleteEntry(key, {
        result: finalResult,
        verifiedCompleteAt: nowFn(),
      })
    }

    return finalResult
  })().finally(() => {
    if (inFlightByKey.get(key) === work) {
      inFlightByKey.delete(key)
    }
  })

  inFlightByKey.set(key, work)
  return work
}
