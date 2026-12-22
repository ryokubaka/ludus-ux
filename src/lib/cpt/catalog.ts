import type { CptCatalogItem } from "@/lib/cpt/types"

/** Named red effects for the first slice. Choosing one writes a pending record. */
export const CPT_EFFECT_CATALOG: readonly CptCatalogItem[] = [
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

export function cptCatalogItem(id: string): CptCatalogItem | null {
  return CPT_EFFECT_CATALOG.find((item) => item.id === id) ?? null
}
