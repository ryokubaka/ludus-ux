import type { ExerciseCatalogItem } from "@/lib/exercise/types"

/** Named red effects for the first slice. Choosing one writes a pending record. */
export const EXERCISE_EFFECT_CATALOG: readonly ExerciseCatalogItem[] = [
  {
    id: "disable-blue-service",
    label: "Disable a blue service",
    summary: "Stop a named service on a blue-team VM after approval.",
  },
  {
    id: "drop-blue-file",
    label: "Place a file on a blue host",
    summary: "Write a named file onto a blue-team VM after approval.",
  },
  {
    id: "create-blue-account",
    label: "Create a local account on a blue host",
    summary: "Add a named local account on a blue-team VM after approval.",
  },
]

export function exerciseCatalogItem(id: string): ExerciseCatalogItem | null {
  return EXERCISE_EFFECT_CATALOG.find((item) => item.id === id) ?? null
}
