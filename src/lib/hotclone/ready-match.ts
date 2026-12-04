/**
 * Pure matching helpers for the Hot Clone Ready catalog. Browser-safe.
 */
import type { HotcloneReadyCatalog, HotcloneReadyItem } from "@/lib/hotclone/types"

export interface GoadHotcloneMatch {
  source: HotcloneReadyItem
  includedExtensions: string[]
  extraExtensions: string[]
}

/** Ready Hot Clone source for a specific blueprint ID, preferring published sources. */
export function findReadyBlueprintSource(
  catalog: HotcloneReadyCatalog | null | undefined,
  blueprintId: string | null | undefined,
): HotcloneReadyItem | null {
  const id = blueprintId?.trim()
  if (!id || !catalog?.pluginReady) return null
  const matches = catalog.items.filter((item) => item.kind === "blueprint" && item.blueprintId === id)
  if (matches.length === 0) return null
  return matches.find((m) => m.published) ?? matches[0] ?? null
}

/** All ready Hot Clone sources for a GOAD lab (any extension set). */
export function findReadyGoadSourcesForLab(
  catalog: HotcloneReadyCatalog | null | undefined,
  lab: string | null | undefined,
): HotcloneReadyItem[] {
  const name = lab?.trim()
  if (!name || !catalog?.pluginReady) return []
  return catalog.items.filter((item) => item.kind === "goad" && item.goadLab === name)
}

/**
 * Picks the best ready Hot Clone source for a GOAD lab + selected extensions:
 * any ready source whose built-in extensions are a subset of `selectedExtensions`
 * can be cloned instantly, with remaining `extraExtensions` installed afterward.
 * Prefers the source covering the most selected extensions (exact match wins),
 * then published over unpublished.
 */
export function matchBestGoadHotclone(
  catalog: HotcloneReadyCatalog | null | undefined,
  lab: string | null | undefined,
  selectedExtensions: Iterable<string>,
): GoadHotcloneMatch | null {
  const sources = findReadyGoadSourcesForLab(catalog, lab)
  if (sources.length === 0) return null
  const want = [...new Set([...selectedExtensions].map((e) => e.trim()).filter(Boolean))].sort()
  const wantSet = new Set(want)

  const compatible = sources.filter((s) => s.goadExtensions.every((ext) => wantSet.has(ext)))
  if (compatible.length === 0) return null

  compatible.sort((a, b) => {
    const byCoverage = b.goadExtensions.length - a.goadExtensions.length
    if (byCoverage !== 0) return byCoverage
    const byPub = Number(b.published) - Number(a.published)
    if (byPub !== 0) return byPub
    return a.label.localeCompare(b.label)
  })
  const best = compatible[0]!
  const includedSet = new Set(best.goadExtensions)
  return {
    source: best,
    includedExtensions: [...best.goadExtensions],
    extraExtensions: want.filter((ext) => !includedSet.has(ext)),
  }
}

/** Human summary of the extension sets ready for a GOAD lab (e.g. "Base lab", "elk, w11-23h2"). */
export function describeReadyExtensionSets(sources: readonly HotcloneReadyItem[]): string {
  if (sources.length === 0) return ""
  const sets = sources.map((s) => (s.goadExtensions.length > 0 ? s.goadExtensions.join(", ") : "Base lab"))
  return [...new Set(sets)].join(" · ")
}
