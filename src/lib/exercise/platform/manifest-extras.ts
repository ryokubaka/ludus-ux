import "server-only"

import { getDb } from "@/lib/core/db"
import { MARKER_NAME_FACT } from "@/lib/exercise/scenario-variants"
import type { ExerciseManifest } from "@/lib/exercise/platform/manifest"
import { cachedManifest } from "@/lib/exercise/platform/manifest-cache"
import { getSlotPlan } from "@/lib/exercise/platform/slot-plans"
import { MARKER_EFFECT_PREFIX } from "@/lib/exercise/scoring-model"
import type { SeatCost } from "@/lib/exercise/platform/types"
import type { ExerciseCatalogItem, ExerciseCheckSpec, ExerciseSlot } from "@/lib/exercise/types"

function describe(check: ExerciseCheckSpec): string {
  if (check.filePath) return `creates the harmless file ${check.filePath}`
  if (check.taskName) return `creates the scheduled task ${check.taskName}, which does nothing`
  if (check.serviceName) return `stops the dummy service ${check.serviceName}`
  if (check.modbusRegister != null) return `changes simulator register ${check.modbusRegister} from its baseline of ${check.expectedBaselineValue ?? "the default"}`
  return `runs ${check.kind}`
}

/** One catalog effect per marker and check in a manifest. */
export function markerEffects(m: ExerciseManifest): ExerciseCatalogItem[] {
  return m.markers.flatMap((marker) =>
    marker.checks.flatMap((check): ExerciseCatalogItem[] => {
      const agents = m.vms.filter((v) => v.calderaAgent && v.targetable && v.cell === "blue" && v.os === check.os)
      const sim = check.modbusHost ? m.vms.find((v) => v.name.toLowerCase() === check.modbusHost!.toLowerCase()) : undefined
      const targetHost = sim?.name ?? marker.runFrom ?? undefined
      if (!targetHost && agents.length === 0) return []
      const split = marker.checks.length > 1
      const os = check.os === "windows" ? "Windows" : "Linux"
      const from = sim && marker.runFrom ? ` from ${marker.runFrom}` : ""
      return [
        {
          id: `${MARKER_EFFECT_PREFIX}${marker.key}${split ? `-${check.os}` : ""}`,
          label: split ? `${marker.name} (${os})` : marker.name,
          summary: `A training marker from the ${m.blueprint} blueprint. Caldera ${describe(check)}${from}.`,
          ...(marker.technique ? { mitreTechnique: marker.technique } : {}),
          ...(targetHost ? { targetHost } : { targetRoles: [...new Set(agents.map((v) => v.role))] }),
          pointsPenalty: 10,
          pointsRecovery: 5,
          // Extras sit outside the scenario's objectives.
          weight: 0,
          calderaAbilityId: marker.abilityId,
          ...(marker.nameFact && marker.defaultName ? { calderaFacts: { [marker.nameFact]: marker.defaultName } } : {}),
          ...(sim && marker.runFrom && marker.runFrom !== sim.name ? { calderaHost: marker.runFrom } : {}),
          check,
          delivery: "caldera",
        },
      ]
    }),
  )
}

/** The catalog plus markers from the teams' blueprints that it does not already use. */
export function withMarkerEffects(exerciseId: string, catalog: readonly ExerciseCatalogItem[]): readonly ExerciseCatalogItem[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT s.blueprint_id AS id FROM exercise_slots s JOIN exercises e ON e.id = s.exercise_id
       WHERE s.exercise_id = ? AND e.red_ops_mode = 'caldera'`,
    )
    .all(exerciseId) as Array<{ id: string }>
  if (rows.length === 0) return catalog
  const used = new Set(catalog.flatMap((c) => (c.calderaAbilityId ? [c.calderaAbilityId.toLowerCase()] : [])))
  const extra = new Map<string, ExerciseCatalogItem>()
  for (const { id } of rows) {
    const m = cachedManifest(id)?.manifest
    if (m?.kind !== "team_range") continue
    for (const item of markerEffects(m)) {
      if (used.has(item.calderaAbilityId!.toLowerCase()) || catalog.some((c) => c.id === item.id)) continue
      const seen = extra.get(item.id)
      extra.set(item.id, seen?.targetRoles && item.targetRoles ? { ...seen, targetRoles: [...new Set([...seen.targetRoles, ...item.targetRoles])] } : (seen ?? item))
    }
  }
  return extra.size > 0 ? [...catalog, ...extra.values()] : catalog
}

/** Facts that carry a marker name: the stock one and any a known manifest declares. */
export function markerNameFacts(): Set<string> {
  const facts = new Set([MARKER_NAME_FACT])
  const rows = getDb().prepare("SELECT blueprint_id AS id FROM exercise_manifests WHERE manifest_json LIKE '%nameFact%'").all() as Array<{ id: string }>
  for (const { id } of rows) for (const m of cachedManifest(id)?.manifest?.markers ?? []) if (m.nameFact) facts.add(m.nameFact)
  return facts
}

/** What a team's extra analyst seats add to the stock blueprint. */
export function extraSeatCost(slot: Pick<ExerciseSlot, "id" | "blueprintId" | "hotcloneSourceId">): SeatCost | undefined {
  if (slot.hotcloneSourceId) return undefined
  const extra = getSlotPlan(slot.id).analystSeats - 1
  if (extra <= 0) return undefined
  const seats = cachedManifest(slot.blueprintId)?.manifest?.seats
  return seats ? { vms: extra, ramGb: extra * seats.ramGb, cpus: extra * seats.cpus } : undefined
}
