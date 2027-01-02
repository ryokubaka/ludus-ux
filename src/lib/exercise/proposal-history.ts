import type { ExerciseEffect } from "@/lib/exercise/types"

/** An attack that was proposed before, ready to fill the form again. */
export interface ProposalTemplate {
  catalogId: string
  label: string
  mitreTactic: string | null
  mitreTechnique: string | null
  objectiveNote: string
  targetName: string | null
  exerciseName: string
  usedAt: number
}

export const PROPOSAL_HISTORY_LIMIT = 30

export type ProposalHistoryEffect = Pick<
  ExerciseEffect,
  "catalogId" | "label" | "mitreTactic" | "mitreTechnique" | "params" | "chosenAt"
> & { targetName: string | null; exerciseName: string }

/** Distinct earlier proposals, newest first. Caldera picks are chosen in Caldera, so they are left out. */
export function proposalHistory(effects: readonly ProposalHistoryEffect[]): ProposalTemplate[] {
  const seen = new Set<string>()
  const out: ProposalTemplate[] = []
  for (const fx of [...effects].sort((a, b) => b.chosenAt - a.chosenAt)) {
    if (fx.catalogId.startsWith("caldera:") || fx.catalogId.startsWith("delivery:")) continue
    const objectiveNote = fx.params?.objectiveNote ?? ""
    const key = JSON.stringify([fx.catalogId, fx.label, fx.mitreTactic, fx.mitreTechnique, objectiveNote])
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      catalogId: fx.catalogId,
      label: fx.label,
      mitreTactic: fx.mitreTactic,
      mitreTechnique: fx.mitreTechnique,
      objectiveNote,
      targetName: fx.targetName,
      exerciseName: fx.exerciseName,
      usedAt: fx.chosenAt,
    })
    if (out.length >= PROPOSAL_HISTORY_LIMIT) break
  }
  return out
}

/** VM names start with the range ID, which differs per team: `IW1-dc01` and `EX2-dc01` are the same seat. */
export function sameSeat(a: string, b: string): boolean {
  const seat = (name: string) => name.slice(name.indexOf("-") + 1).toLowerCase()
  return seat(a) === seat(b)
}
