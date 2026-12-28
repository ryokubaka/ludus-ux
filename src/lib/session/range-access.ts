import { ludusRequest } from "@/lib/ludus/ludus-client"
import { extractArray } from "@/lib/core/utils"
import type { RangeAccessEntry } from "@/lib/core/types"

/**
 * Whether the user behind this API key can open the range, according to Ludus.
 * A failed lookup is a refusal: callers use this before a root or PocketBase
 * fallback that would act on any tenant's range.
 */
export async function callerCanAccessRange(rangeId: string, apiKey: string): Promise<boolean> {
  const key = apiKey.trim()
  if (!key || !rangeId) return false
  const accRes = await ludusRequest<unknown>("/ranges/accessible", { apiKey: key })
  if (!accRes.error && accRes.status >= 200 && accRes.status < 300 && accRes.data != null) {
    const entries = extractArray<RangeAccessEntry>(accRes.data)
    return entries.some((e) => (e?.rangeID ?? "").trim() === rangeId)
  }
  const rangeRes = await ludusRequest<unknown>(`/range?rangeID=${encodeURIComponent(rangeId)}`, {
    apiKey: key,
  })
  if (rangeRes.error || rangeRes.status < 200 || rangeRes.status >= 300 || rangeRes.data == null) {
    return false
  }
  const rows = extractArray<Record<string, unknown>>(rangeRes.data)
  if (rows.length > 0) {
    return rows.some((r) => String(r?.rangeID ?? r?.RangeID ?? "").trim() === rangeId)
  }
  if (typeof rangeRes.data === "object") {
    const obj = rangeRes.data as Record<string, unknown>
    const inner = (obj.result && typeof obj.result === "object" ? obj.result : obj) as Record<string, unknown>
    return String(inner.rangeID ?? inner.RangeID ?? "").trim() === rangeId
  }
  return false
}
