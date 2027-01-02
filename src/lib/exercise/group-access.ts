import "server-only"

import type { GroupObject } from "@/lib/core/types"
import { parseLudusGroupList } from "@/lib/core/utils"
import { ludusRequest } from "@/lib/ludus/ludus-client"

const lower = (v: string) => v.trim().toLowerCase()

function ids(data: unknown, keys: string[]): string[] {
  return parseLudusGroupList<object>(data).flatMap((entry) => {
    if (typeof entry === "string") return [entry]
    const rec = entry as Record<string, unknown> | null
    const id = keys.map((k) => rec?.[k]).find((v) => typeof v === "string" && v)
    return id ? [id as string] : []
  })
}

async function read(apiKey: string, path: string): Promise<unknown> {
  const res = await ludusRequest<unknown>(path, { apiKey, timeout: 15_000 }).catch(() => ({ status: 0, error: "unreachable", data: undefined }))
  // Ludus versions without groups answer 404.
  if (res.status === 404) return []
  if (res.error) throw new Error("Could not check which groups have access to these ranges. Try again in a moment.")
  return res.data
}

/**
 * For each wanted range, a non-admin who reaches it through a Ludus group.
 * `ordinary` maps lowercase user IDs of non-admins to their IDs.
 */
export async function groupHolders(
  apiKey: string,
  rangeIds: readonly string[],
  ordinary: ReadonlyMap<string, string>,
): Promise<Map<string, { user: string; group: string }>> {
  const out = new Map<string, { user: string; group: string }>()
  const wanted = new Set(rangeIds.map(lower))
  if (wanted.size === 0 || ordinary.size === 0) return out
  const groups = parseLudusGroupList<GroupObject>(await read(apiKey, "/groups"))
  await Promise.all(
    groups.map(async (group) => {
      const name = group.name ?? group.groupName ?? group.id
      if (!name || group.numRanges === 0) return
      const base = `/groups/${encodeURIComponent(name)}`
      const ranges = ids(group.ranges ?? (await read(apiKey, `${base}/ranges`)), ["rangeID", "id"]).map(lower).filter((r) => wanted.has(r))
      if (ranges.length === 0) return
      const members = ids(group.members ?? (await read(apiKey, `${base}/users`)), ["userID"])
      const user = [...members, ...ids(group.managers ?? [], ["userID"])].map((m) => ordinary.get(lower(m))).find(Boolean)
      if (user) for (const r of ranges) out.set(r, { user, group: name })
    }),
  )
  return out
}
