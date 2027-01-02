/**
 * How a scenario scores. `points` is the original model: each effect subtracts its penalty and
 * returns its recovery. `objectives` scores a fixed set of scenario objectives as a percentage.
 */

import { getExerciseRoeRule } from "@/lib/exercise/roe"

export interface ObjectiveScoring {
  /** Share of an objective's weight earned for a prompt recovery, 0..1. Prevention earns all of it. */
  recoveryCredit: number
  /** Recovery within this many minutes earns the full recovery credit. */
  fullCreditMinutes: number
  /** By this many minutes the credit has fallen to `lateCredit`. */
  decayMinutes: number
  /** Share of the recovery credit left after `decayMinutes`, 0..1. */
  lateCredit: number
}

export interface RubricCriterion {
  id: string
  label: string
  max: number
  description?: string
}

export interface ScenarioScoring {
  model: "points" | "objectives"
  objectives: ObjectiveScoring
  /** What a direct Caldera step or a delivery costs. Unset keeps the default of 10 and 5. */
  adhocPoints?: { penalty: number; recovery: number }
  /** Multiplier on the built-in ROE deductions. Unset keeps `defaultRoeScale`. */
  roeScale?: number
  /** Exact ROE deduction per rule id. These are not scaled. */
  roePenalties?: Record<string, number>
  rubric: RubricCriterion[]
  /** Share of the combined score that comes from the rubric, 0..1. */
  rubricWeight: number
}

export const DEFAULT_OBJECTIVE_SCORING: ObjectiveScoring = {
  recoveryCredit: 0.8,
  fullCreditMinutes: 30,
  decayMinutes: 240,
  lateCredit: 0.4,
}

export const DEFAULT_RUBRIC: RubricCriterion[] = [
  { id: "detection", label: "Detection and triage", max: 25 },
  { id: "containment", label: "Containment with minimal collateral damage", max: 25 },
  { id: "reporting", label: "Incident reporting", max: 25 },
  { id: "communication", label: "Communication and coordination", max: 25 },
]

export const DEFAULT_SCORING: ScenarioScoring = {
  model: "points",
  objectives: DEFAULT_OBJECTIVE_SCORING,
  rubric: DEFAULT_RUBRIC,
  rubricWeight: 0,
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  if (value == null || value === "") return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`"${String(value)}" is not a number.`)
  return Math.min(max, Math.max(min, n))
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Built-in ROE deductions were sized for points. A quarter of them suits a 100-point objective score. */
export function defaultRoeScale(model: ScenarioScoring["model"]): number {
  return model === "objectives" ? 0.25 : 1
}

/** Points a violation of `ruleId` costs before a reviewer changes it. */
export function roePenalty(scoring: ScenarioScoring | null | undefined, ruleId: string): number {
  const rule = getExerciseRoeRule(ruleId)
  const exact = rule ? scoring?.roePenalties?.[rule.id] : undefined
  if (exact != null) return exact
  const scale = scoring?.roeScale ?? defaultRoeScale(scoring?.model ?? "points")
  if (scale === 0) return 0
  return Math.min(500, Math.max(1, Math.round((rule?.defaultPenalty ?? 15) * scale)))
}

function parseRoePenalties(raw: unknown): Record<string, number> | undefined {
  if (raw == null) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("scoring.roe_penalties must map rule ids to points.")
  const out: Record<string, number> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (!getExerciseRoeRule(id)) throw new Error(`scoring.roe_penalties has an unknown rule "${id}".`)
    if (value == null || value === "") throw new Error(`scoring.roe_penalties.${id} needs a number.`)
    out[id] = Math.round(num(value, 0, 0, 500))
  }
  return Object.keys(out).length ? out : undefined
}

export function parseScenarioScoring(rawScoring: unknown, rawRubric: unknown): ScenarioScoring {
  const s = rec(rawScoring)
  const model = s.model == null ? "points" : String(s.model).trim()
  if (model !== "points" && model !== "objectives") throw new Error('scoring.model must be "points" or "objectives".')
  const d = DEFAULT_OBJECTIVE_SCORING
  const fullCreditMinutes = num(s.full_credit_minutes, d.fullCreditMinutes, 0, 10080)
  const objectives: ObjectiveScoring = {
    recoveryCredit: num(s.recovery_credit, d.recoveryCredit, 0, 1),
    fullCreditMinutes,
    decayMinutes: num(s.decay_minutes, Math.max(d.decayMinutes, fullCreditMinutes), fullCreditMinutes, 10080),
    lateCredit: num(s.late_credit, d.lateCredit, 0, 1),
  }
  const adhoc = s.adhoc_points
  const adhocPoints =
    adhoc == null
      ? model === "objectives"
        ? { penalty: 0, recovery: 0 }
        : undefined
      : typeof adhoc === "number"
        ? { penalty: Math.round(num(adhoc, 0, 0, 1000)), recovery: Math.round(num(adhoc, 0, 0, 1000) / 2) }
        : { penalty: Math.round(num(rec(adhoc).penalty, 0, 0, 1000)), recovery: Math.round(num(rec(adhoc).recovery, 0, 0, 1000)) }

  let rubric = DEFAULT_RUBRIC
  if (Array.isArray(rawRubric)) {
    const seen = new Set<string>()
    rubric = rawRubric.map((raw, i) => {
      const c = rec(raw)
      const label = String(c.label ?? "").trim()
      const id = String(c.id ?? "").trim() || label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
      if (!label || !id) throw new Error(`rubric[${i}] needs a label.`)
      if (seen.has(id)) throw new Error(`Duplicate rubric id "${id}".`)
      seen.add(id)
      const description = String(c.description ?? "").trim()
      return { id, label, max: num(c.max, 25, 1, 1000), ...(description ? { description } : {}) }
    })
  }
  const roePenalties = parseRoePenalties(s.roe_penalties)
  return {
    model,
    objectives,
    ...(adhocPoints ? { adhocPoints } : {}),
    ...(s.roe_scale == null || s.roe_scale === "" ? {} : { roeScale: num(s.roe_scale, 1, 0, 10) }),
    ...(roePenalties ? { roePenalties } : {}),
    rubric,
    rubricWeight: num(s.rubric_weight, 0, 0, 1),
  }
}

/** The YAML keys that carry `scoring` back out. Empty for the defaults. */
export function scoringToYaml(scoring: ScenarioScoring | undefined): { scoring: Record<string, unknown>; rubric?: RubricCriterion[] } {
  if (!scoring) return { scoring: {} }
  const out: Record<string, unknown> = {}
  if (scoring.model === "objectives") {
    out.model = "objectives"
    out.recovery_credit = scoring.objectives.recoveryCredit
    out.full_credit_minutes = scoring.objectives.fullCreditMinutes
    out.decay_minutes = scoring.objectives.decayMinutes
    out.late_credit = scoring.objectives.lateCredit
  }
  if (scoring.adhocPoints && !(scoring.model === "objectives" && !scoring.adhocPoints.penalty && !scoring.adhocPoints.recovery)) {
    out.adhoc_points = { ...scoring.adhocPoints }
  }
  if (scoring.roeScale != null) out.roe_scale = scoring.roeScale
  if (scoring.roePenalties && Object.keys(scoring.roePenalties).length) out.roe_penalties = { ...scoring.roePenalties }
  if (scoring.rubricWeight > 0) out.rubric_weight = scoring.rubricWeight
  const custom = JSON.stringify(scoring.rubric) !== JSON.stringify(DEFAULT_RUBRIC)
  return { scoring: out, ...(custom ? { rubric: scoring.rubric.map((c) => ({ ...c })) } : {}) }
}

/** Share of an objective's weight earned for recovering after `ms`. */
export function recoveryCredit(scoring: ObjectiveScoring, ms: number): number {
  const minutes = ms / 60_000
  if (minutes <= scoring.fullCreditMinutes) return scoring.recoveryCredit
  const span = scoring.decayMinutes - scoring.fullCreditMinutes
  const progress = span <= 0 ? 1 : Math.min(1, (minutes - scoring.fullCreditMinutes) / span)
  return scoring.recoveryCredit * (1 - progress * (1 - scoring.lateCredit))
}

/** Prefix of the extra marker effects a blueprint manifest offers. */
export const MARKER_EFFECT_PREFIX = "manifest-"

/**
 * Weight of an effect under objective scoring. Zero means unscored. `item` is its catalog entry;
 * extra blueprint markers carry weight 0 there and stay unscored after they leave the catalog.
 */
export function objectiveWeight(catalogId: string, item: { weight?: number; pointsPenalty: number } | undefined, fallback = 10): number {
  if (isAdhocEffect(catalogId)) return 0
  if (item) return item.weight ?? item.pointsPenalty
  return catalogId.startsWith(MARKER_EFFECT_PREFIX) ? 0 : fallback
}

/** Steps that carry out or prepare an objective. They are not objectives themselves. */
export function isAdhocEffect(catalogId: string): boolean {
  return catalogId.startsWith("caldera:") || catalogId.startsWith("delivery:")
}
