/**
 * Fresh Hot Clone source range IDs. Browser-safe.
 *
 * Every fresh source is still `HC` plus six letters or digits, so it stays in the
 * reserved source shape. The two letters after `HC` say what the range is.
 */
import { newRangeUid } from "@/lib/range/range-uid"

const LAB_CODES: Readonly<Record<string, string>> = {
  GOADMINI: "GM",
  GOADLIGHT: "GL",
  GOADSMOKE: "GS",
  GOAD: "GD",
  DRACARYS: "DR",
  NHA: "NH",
  ADFS: "AF",
  SCCM: "SC",
}

/** Two letters after `HC`. Blueprint is `BP`. A known lab uses its code. Anything else is `GX`. */
export function sourceRangeTypeCode(kind: "blueprint" | "goad", lab?: string | null): string {
  if (kind === "blueprint") return "BP"
  const key = (lab ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "")
  return LAB_CODES[key] ?? "GX"
}

/** Words for the two-letter code, for the range step. */
export function sourceRangeTypeLabel(kind: "blueprint" | "goad", lab?: string | null): string {
  if (kind === "blueprint") return "Blueprint"
  const name = (lab ?? "").trim()
  return name || "GOAD"
}

/**
 * `HC` + type code + four characters from `tail`. `tail` is the wizard's stable
 * uid so the preview and the created range match. Without it, a new uid is used.
 */
export function hotcloneSourceRangeId(kind: "blueprint" | "goad", lab?: string | null, tail?: string): string {
  const raw = (tail && tail.length > 0 ? tail : newRangeUid()).toUpperCase().replace(/[^0-9A-Z]/g, "")
  const suffix = (raw + "0000").slice(0, 4)
  return `HC${sourceRangeTypeCode(kind, lab)}${suffix}`
}

const GOAD_CODES: ReadonlySet<string> = new Set([...Object.values(LAB_CODES), "GX"])

/** What the type code in a source range ID says. Null for an ID typed by hand, which may be either. */
export function sourceKindFromRangeId(rangeId: string): "blueprint" | "goad" | null {
  const code = rangeId.slice(2, 4)
  if (code === "BP") return "blueprint"
  return GOAD_CODES.has(code) ? "goad" : null
}
