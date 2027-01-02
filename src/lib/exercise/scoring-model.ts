/**
 * How a scenario scores. `points` is the original model: each effect subtracts its penalty and
 * returns its recovery. `objectives` scores a fixed set of scenario objectives as a percentage.
 */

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
  return {
    model,
    objectives,
    ...(adhocPoints ? { adhocPoints } : {}),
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

/** Steps that carry out or prepare an objective. They are not objectives themselves. */
export function isAdhocEffect(catalogId: string): boolean {
  return catalogId.startsWith("caldera:") || catalogId.startsWith("delivery:")
}
