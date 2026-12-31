import "server-only"

import crypto from "crypto"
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
  storedAt: number
  complete: boolean
}

const FRESH_COMPLETE_TTL_MS = 2_000
const LAST_COMPLETE_FALLBACK_TTL_MS = 30_000
const RETRY_DELAY_MS = 350
const MAX_PARTIAL_RETRIES = 2

const inFlightByKey = new Map<string, Promise<LudusRangeResult>>()
const recentCompleteByKey = new Map<string, CachedRangeEntry>()

registerLudusSwrInvalidator((resource) => {
  if (resource === "ranges") {
    recentCompleteByKey.clear()
  }
})

export function clearLudusRangeFetchCache(): void {
  recentCompleteByKey.clear()
}

function hashKeyPart(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16)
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
    hashKeyPart(opts.apiKey),
    opts.useAdminEndpoint ? "admin" : "user",
    opts.userOverride?.trim() || "",
    normalizedPath,
  ].join("|")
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
  },
): Promise<LudusRangeResult> {
  const key = buildRangeFlightKey(path, opts)
  const now = Date.now()

  if (!opts.bypassFreshCache) {
    const cached = recentCompleteByKey.get(key)
    if (cached && cached.complete && now - cached.storedAt < FRESH_COMPLETE_TTL_MS) {
      return cached.result
    }
  }

  const existing = inFlightByKey.get(key)
  if (existing) return existing

  const req = opts.requestFn ?? ludusRequest
  const delayMs = opts.retryDelayMs ?? RETRY_DELAY_MS

  const work = (async (): Promise<LudusRangeResult> => {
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
    for (let attempt = 0; attempt < MAX_PARTIAL_RETRIES && shouldRetryPartialRangeVms(payload); attempt++) {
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
        payload = normalizeRangePayload(mergePartialRangePayloads(payload, retry.data))
      }
    }

    // If Ludus still returned fewer VMs than `numberOfVMs` after retries, merge
    // against a recently verified complete snapshot so live VMs don't flicker out.
    if (shouldRetryPartialRangeVms(payload)) {
      const prevComplete = recentCompleteByKey.get(key)
      if (
        prevComplete &&
        prevComplete.complete &&
        Date.now() - prevComplete.storedAt < LAST_COMPLETE_FALLBACK_TTL_MS &&
        prevComplete.result.data
      ) {
        payload = normalizeRangePayload(mergePartialRangePayloads(prevComplete.result.data, payload))
      }
    }

    const finalResult: LudusRangeResult = {
      ...first,
      data: payload,
    }

    if (isCompleteRangePayload(payload)) {
      recentCompleteByKey.set(key, {
        result: finalResult,
        storedAt: Date.now(),
        complete: true,
      })
    }

    return finalResult
  })().finally(() => {
    inFlightByKey.delete(key)
  })

  inFlightByKey.set(key, work)
  return work
}
