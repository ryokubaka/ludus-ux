import { isAdhocEffect, recoveryCredit, type ObjectiveScoring } from "@/lib/exercise/scoring-model"
import { activeDurationMs, type ExerciseCatalogItem, type ExerciseEffect, type ExerciseGrade, type ExercisePause, type SlotScoreSummary } from "@/lib/exercise/types"

export function isPrevented(fx: ExerciseEffect, grade: ExerciseGrade | undefined): boolean {
  return grade?.status === "blocked" && (!!fx.prevented || (grade.firstInEffectAt == null && fx.checkSpec?.objective === "hardening"))
}

/**
 * Objective scoring. Each scenario objective counts once per team, from the first time it took
 * effect. The score is the weighted share of credit over the objectives that team has faced, so a
 * team that received fewer attacks gains nothing. Ad hoc Caldera steps and deliveries never count.
 */
export function computeObjectiveScore(input: {
  scoring: ObjectiveScoring
  catalog: readonly ExerciseCatalogItem[]
  effects: readonly ExerciseEffect[]
  grades: ReadonlyMap<string, ExerciseGrade>
  penalties: ReadonlyArray<{ timestamp: number; points: number; event: string }>
  pauses: readonly ExercisePause[]
}): { score: number; scored: number; timeline: SlotScoreSummary["timeline"] } {
  const weights = new Map(input.catalog.map((c) => [c.id, c.weight ?? c.pointsPenalty]))
  type Step = { timestamp: number; event: string; effectId?: string; status?: "in_effect" | "blocked"; apply: () => void }
  const steps: Step[] = []
  const credit = new Map<string, { weight: number; earned: number }>()
  let deducted = 0
  const seen = new Set<string>()

  for (const fx of input.effects) {
    if (isAdhocEffect(fx.catalogId)) continue
    const grade = input.grades.get(fx.id)
    const status = grade?.status ?? "in_effect"
    if (status === "awaiting" || status === "unknown") continue
    const key = fx.catalogId.startsWith("manual:") ? fx.id : fx.catalogId
    const weight = weights.get(fx.catalogId) ?? fx.pointsPenalty
    if (weight <= 0 || seen.has(key)) continue
    seen.add(key)
    const sent = fx.sentAt ?? fx.chosenAt
    if (isPrevented(fx, grade)) {
      steps.push({
        timestamp: grade!.blockedAt ?? grade!.recordedAt,
        event: `Prevented: ${fx.label}`,
        effectId: fx.id,
        status: "blocked",
        apply: () => credit.set(key, { weight, earned: weight }),
      })
      continue
    }
    const start = grade?.firstInEffectAt ?? sent
    steps.push({
      timestamp: start,
      event: `Red effect took hold: ${fx.label}`,
      effectId: fx.id,
      status: "in_effect",
      apply: () => credit.set(key, { weight, earned: 0 }),
    })
    if (status === "blocked") {
      const end = grade?.blockedAt ?? grade?.recordedAt ?? start
      const share = recoveryCredit(input.scoring, activeDurationMs(start, end, input.pauses))
      steps.push({
        timestamp: end,
        event: `Recovered (${Math.round(share * 100)}% credit): ${fx.label}`,
        effectId: fx.id,
        status: "blocked",
        apply: () => credit.set(key, { weight, earned: weight * share }),
      })
    }
  }
  for (const p of input.penalties) {
    steps.push({ timestamp: p.timestamp, event: p.event, apply: () => (deducted += p.points) })
  }

  const current = () => {
    let total = 0
    let earned = 0
    for (const c of credit.values()) {
      total += c.weight
      earned += c.earned
    }
    const pct = total > 0 ? (earned / total) * 100 : 100
    return Math.max(0, Math.round((pct - deducted) * 10) / 10)
  }
  steps.sort((a, b) => a.timestamp - b.timestamp)
  const timeline = steps.map((s) => {
    s.apply()
    return { timestamp: s.timestamp, score: current(), event: s.event, effectId: s.effectId, status: s.status }
  })
  return { score: current(), scored: credit.size, timeline }
}
