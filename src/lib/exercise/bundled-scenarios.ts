import "server-only"
import { logWarn } from "@/lib/logs/log-safe"

import fs from "fs"
import path from "path"
import { createExerciseScenarioVersion, listExerciseScenarios } from "@/lib/exercise/gateway-store"
import { DEFAULT_TRAINING_SCENARIO_YAML, parseScenarioYaml, slugifyScenarioName } from "@/lib/exercise/scenario"
import type { ExerciseScenarioRecord } from "@/lib/exercise/types"

export interface BundledScenario {
  id: string
  name: string
  description: string
  blueprint: string
  effectCount: number
  injectCount: number
  scoringModel: "points" | "objectives"
  /** The saved copy of this exact content, when someone already added it. */
  scenarioId: string | null
}

/** Every `*.yml` here ships with LUX as a sample. */
const SAMPLE_DIR = path.join(process.cwd(), "docs", "exercise-playbook")

function sources(): Array<{ id: string; yaml: string }> {
  const out: Array<{ id: string; yaml: string }> = []
  let files: string[] = []
  try {
    files = fs.readdirSync(SAMPLE_DIR).filter((f) => /\.ya?ml$/.test(f)).sort()
  } catch {
    // The built-in starter is always available.
  }
  for (const file of files) out.push({ id: file.replace(/\.ya?ml$/, ""), yaml: fs.readFileSync(path.join(SAMPLE_DIR, file), "utf8").trim() })
  out.push({ id: "starter", yaml: DEFAULT_TRAINING_SCENARIO_YAML.trim() })
  return out
}

function savedCopy(yaml: string, saved: ExerciseScenarioRecord[]): ExerciseScenarioRecord | undefined {
  return saved.find((s) => s.status === "approved" && s.yamlContent.trim() === yaml)
}

export function listBundledScenarios(): BundledScenario[] {
  const saved = listExerciseScenarios()
  return sources().flatMap(({ id, yaml }) => {
    try {
      const doc = parseScenarioYaml(yaml)
      return [{
        id,
        name: doc.name,
        description: doc.description,
        blueprint: doc.blueprint,
        effectCount: doc.effects.length,
        injectCount: doc.injects.length,
        scoringModel: doc.scoring.model,
        scenarioId: savedCopy(yaml, saved)?.id ?? null,
      }]
    } catch (err) {
      logWarn(`[exercise] sample scenario ${id} is invalid: ${err instanceof Error ? err.message : String(err)}`)
      return []
    }
  })
}

/** Save a sample as a ready scenario, or return the copy saved earlier. */
export function addBundledScenario(id: string, createdBy: string): ExerciseScenarioRecord {
  const source = sources().find((s) => s.id === id)
  if (!source) throw new Error("Unknown sample scenario.")
  return (
    savedCopy(source.yaml, listExerciseScenarios()) ??
    createExerciseScenarioVersion({
      slug: slugifyScenarioName(parseScenarioYaml(source.yaml).name),
      yamlContent: source.yaml,
      createdBy,
      status: "approved",
    })
  )
}
