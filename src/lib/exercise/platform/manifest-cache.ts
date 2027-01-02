import "server-only"

import { getDb } from "@/lib/core/db"
import { manifestVmFor, type ExerciseManifest, type ManifestVm } from "@/lib/exercise/platform/manifest"

export interface CachedManifest {
  manifest: ExerciseManifest | null
  problem: string | null
  fetchedAt: number
}

const parsed = new Map<string, { json: string; manifest: ExerciseManifest }>()

export function cachedManifest(blueprintId: string): CachedManifest | null {
  const row = getDb().prepare("SELECT manifest_json, problem, fetched_at FROM exercise_manifests WHERE blueprint_id = ?").get(blueprintId) as
    | { manifest_json: string | null; problem: string | null; fetched_at: number }
    | undefined
  if (!row) return null
  let manifest: ExerciseManifest | null = null
  if (row.manifest_json) {
    let hit = parsed.get(blueprintId)
    if (hit?.json !== row.manifest_json) {
      hit = { json: row.manifest_json, manifest: JSON.parse(row.manifest_json) as ExerciseManifest }
      parsed.set(blueprintId, hit)
    }
    manifest = hit.manifest
  }
  return { manifest, problem: row.problem, fetchedAt: row.fetched_at }
}

export function storeManifest(blueprintId: string, manifest: ExerciseManifest | null, problem: string | null): void {
  getDb()
    .prepare("INSERT OR REPLACE INTO exercise_manifests (blueprint_id, manifest_json, problem, fetched_at) VALUES (?, ?, ?, ?)")
    .run(blueprintId, manifest ? JSON.stringify(manifest) : null, problem, Date.now())
}

export function cachedControlManifest(): ExerciseManifest | null {
  const rows = getDb()
    .prepare("SELECT blueprint_id FROM exercise_manifests WHERE manifest_json IS NOT NULL ORDER BY fetched_at DESC")
    .all() as Array<{ blueprint_id: string }>
  for (const r of rows) {
    const m = cachedManifest(r.blueprint_id)?.manifest
    if (m?.kind === "control_zone") return m
  }
  return null
}

export function manifestForRange(rangeId: string): ExerciseManifest | null {
  const slot = getDb().prepare("SELECT blueprint_id FROM exercise_slots WHERE range_id = ?").get(rangeId) as { blueprint_id: string } | undefined
  const m = slot ? cachedManifest(slot.blueprint_id)?.manifest : null
  return m?.kind === "team_range" ? m : null
}

/** Adds what the manifest says about targeting. VMs it does not describe come back unchanged. */
export function withManifestTargets<T extends { name: string; rangeId: string }>(
  vms: readonly T[],
): Array<T & { acceptsRoles?: string[]; targetable?: boolean }> {
  const byRange = new Map<string, ExerciseManifest | null>()
  return vms.map((vm) => {
    if (!byRange.has(vm.rangeId)) byRange.set(vm.rangeId, manifestForRange(vm.rangeId))
    const m = byRange.get(vm.rangeId)
    const entry: ManifestVm | null = m ? manifestVmFor(m, vm.rangeId, vm.name) : null
    return entry ? { ...vm, acceptsRoles: entry.acceptsRoles, targetable: entry.targetable } : vm
  })
}
