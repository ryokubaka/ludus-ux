import type { RangeObject, UserObject } from "@/lib/core/types"

/**
 * Value cached under `queryKeys.adminRangesData`. Every reader of that key must
 * store this whole shape. A narrower one blanks the other tab.
 */
export interface AdminRangesData {
  ranges: RangeObject[]
  users: UserObject[]
  ownership: Record<string, string>
  partial?: { unresolvedRangeIDs?: string[]; truncated?: boolean }
}

export async function fetchAdminRangesData(force = false): Promise<AdminRangesData> {
  const res = await fetch(`/api/admin/ranges-data${force ? "?refresh=1" : ""}`)
  if (!res.ok) {
    const d = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(d.error || `HTTP ${res.status}`)
  }
  const data = (await res.json()) as Partial<AdminRangesData>
  return {
    ...data,
    ranges: data.ranges ?? [],
    users: data.users ?? [],
    ownership: data.ownership ?? {},
  }
}
