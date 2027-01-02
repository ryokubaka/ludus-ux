import type { ExerciseScenarioRecord } from "@/lib/exercise/types"

export interface ViewedScenario {
  name: string
  /** For example "Version 3, approved". */
  subtitle: string
  yamlContent: string
  fileName: string
}

export function viewedSavedScenario(scenario: ExerciseScenarioRecord): ViewedScenario {
  return {
    name: scenario.name,
    subtitle: `Version ${scenario.version}${scenario.status === "archived" ? ", archived" : ""}`,
    yamlContent: scenario.yamlContent,
    fileName: `${scenario.slug}-v${scenario.version}.yml`,
  }
}
