import "server-only"

import { hotcloneWarnings, type ExerciseManifest } from "@/lib/exercise/platform/manifest"
import { loadManifest } from "@/lib/exercise/platform/manifest-source"
import { cloneSourceProblem, configRoles, countAnalystSeats } from "@/lib/exercise/platform/range-config"
import type { HotcloneSourceCheck } from "@/lib/exercise/platform/types"
import { getSourceInternal } from "@/lib/hotclone/store"

export async function checkCloneSource(sourceId: string, apiKey: string): Promise<HotcloneSourceCheck & { manifest: ExerciseManifest | null }> {
  const source = getSourceInternal(sourceId)
  const out = { sourceId, blueprintId: source?.blueprintId ?? null, problem: null as string | null, warnings: [] as string[], seats: 1, manifest: null as ExerciseManifest | null }
  if (!source) return { ...out, problem: "That Hot Clone source no longer exists." }
  if (!source.blueprintId) return { ...out, problem: "Exercise teams need a Hot Clone source built from an exercise blueprint." }
  const { manifest, problem } = await loadManifest(source.blueprintId, apiKey)
  if (!manifest) {
    return { ...out, problem: problem ?? `${source.blueprintId} publishes no exercise manifest, so LUX cannot prepare its clones. Deploy from the blueprint.` }
  }
  out.manifest = manifest
  out.warnings = hotcloneWarnings(manifest.hotclone?.onlyRoles ?? [])
  if (!manifest.hotclone?.supported) return { ...out, problem: `${manifest.blueprint} does not support Hot Clone.` }
  if (source.configYaml) {
    out.problem = cloneSourceProblem(source.configYaml, manifest)
    if (!out.problem) {
      out.warnings = hotcloneWarnings(configRoles(source.configYaml))
      if (manifest.seats) out.seats = countAnalystSeats(source.configYaml, manifest.seats) || 1
    }
  }
  return out
}
