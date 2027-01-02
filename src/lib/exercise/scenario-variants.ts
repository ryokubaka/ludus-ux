import type { ExerciseCatalogItem, ExerciseCheckSpec } from "@/lib/exercise/types"

/**
 * Per-run names. A scenario lists choices under `variants` and writes `[[key]]` where one goes.
 * Each exercise picks one choice per key, the same for all of its teams.
 */
export type ScenarioVariants = Record<string, string[]>

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/
const VALUE_RE = /^[A-Za-z0-9_-]{1,40}$/

/** The Caldera fact the stock named markers read. */
export const MARKER_NAME_FACT = "exercise.marker"

/** Names go into shell and PowerShell commands, so only plain characters pass. */
export const isMarkerName = (value: string) => VALUE_RE.test(value)
const TOKEN_RE = /\[\[([a-z][a-z0-9_]{0,39})\]\]/g

export function parseScenarioVariants(raw: unknown): ScenarioVariants | undefined {
  if (raw == null) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("variants must map each name to a list of choices.")
  const out: ScenarioVariants = {}
  for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!KEY_RE.test(key)) throw new Error(`variants.${key}: use lowercase letters, digits, and '_'.`)
    const choices = (Array.isArray(list) ? list : [list]).map((v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : ""))
    if (choices.length === 0) throw new Error(`variants.${key} needs at least one choice.`)
    for (const choice of choices) {
      if (!isMarkerName(choice)) throw new Error(`variants.${key}: ${choice ? `"${choice}"` : "each choice"} must be 1-40 letters, digits, '_' or '-'.`)
    }
    out[key] = choices
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** FNV-1a with a final mix, so nearby seeds spread out. */
function hash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

/** One choice per key. Without a seed, the first choice of each. */
export function pickVariants(variants: ScenarioVariants, seed?: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(variants).map(([key, list]) => [key, list[seed === undefined ? 0 : hash(`${seed}:${key}`) % list.length]!]),
  )
}

export function fillVariants(text: string, picks: Record<string, string>): string {
  return text.replace(TOKEN_RE, (whole, key: string) => (Object.hasOwn(picks, key) ? picks[key]! : whole))
}

function fillRecord(rec: Record<string, string>, picks: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, fillVariants(v, picks)]))
}

export function fillCheckVariants(spec: ExerciseCheckSpec, picks: Record<string, string>): ExerciseCheckSpec {
  const out = { ...spec }
  for (const key of ["filePath", "taskName", "username", "serviceName"] as const) {
    const value = out[key]
    if (value) out[key] = fillVariants(value, picks)
  }
  return out
}

export function fillEffectVariants(item: ExerciseCatalogItem, picks: Record<string, string>): ExerciseCatalogItem {
  return {
    ...item,
    label: fillVariants(item.label, picks),
    summary: fillVariants(item.summary, picks),
    ...(item.defaultParams ? { defaultParams: fillRecord(item.defaultParams, picks) } : {}),
    ...(item.calderaFacts ? { calderaFacts: fillRecord(item.calderaFacts, picks) } : {}),
    ...(item.check ? { check: fillCheckVariants(item.check, picks) } : {}),
  }
}

export function fillInjectVariants<T extends { title: string; body: string }>(inject: T, picks: Record<string, string>): T {
  return { ...inject, title: fillVariants(inject.title, picks), body: fillVariants(inject.body, picks) }
}

/** The document one exercise runs. */
export function applyScenarioVariants<T extends { variants?: ScenarioVariants; effects: ExerciseCatalogItem[]; injects: Array<{ title: string; body: string }> }>(
  doc: T,
  seed?: string,
): T {
  if (!doc.variants) return doc
  const picks = pickVariants(doc.variants, seed)
  return {
    ...doc,
    effects: doc.effects.map((e) => fillEffectVariants(e, picks)),
    injects: doc.injects.map((i) => fillInjectVariants(i, picks)),
  }
}

/** `[[key]]` tokens that name no declared variant. */
export function unknownVariants(doc: { variants?: ScenarioVariants; effects: ExerciseCatalogItem[]; injects: Array<{ title: string; body: string }> }): string[] {
  const text = JSON.stringify([doc.effects, doc.injects])
  return [...new Set([...text.matchAll(TOKEN_RE)].map((m) => m[1]!))].filter((key) => !doc.variants || !Object.hasOwn(doc.variants, key))
}
