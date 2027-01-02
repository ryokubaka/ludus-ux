"use client"

import { createContext, useContext } from "react"
import { formatOffset } from "@/lib/exercise/clock-format"
import type { EffectEvent } from "@/lib/exercise/flow-types"
import { isAdhocEffect, type ScenarioScoring } from "@/lib/exercise/scoring-model"
import { effectScoringText, effectSendBlock, type ExerciseCatalogItem, type ExerciseRecord, type ExerciseSlot } from "@/lib/exercise/types"

export interface ExerciseFlow {
  exercise: ExerciseRecord
  slots: ExerciseSlot[]
  catalog: readonly ExerciseCatalogItem[]
  dayMinutes: number | null
  scoring: ScenarioScoring | null
  events: EffectEvent[]
  canChoose: boolean
  canApprove: boolean
  canSend: boolean
  /** The team chosen for the whole page. Empty means every team. */
  team: string
  nowMs: () => number
  refresh: () => Promise<unknown>
}

/** What panels share on the exercise page. Null when a panel is shown on its own. */
export const ExerciseFlowContext = createContext<ExerciseFlow | null>(null)

export const useExerciseFlow = () => useContext(ExerciseFlowContext)

export function useOffsetText(): (minutes: number) => string {
  const day = useExerciseFlow()?.dayMinutes
  return (minutes) => formatOffset(minutes, day)
}

/** Why an effect cannot run now, for one team or for the exercise. */
export function useSendBlock(status: ExerciseRecord["status"]): (slotId?: string | null) => string | null {
  const flow = useExerciseFlow()
  return (slotId) => effectSendBlock({ status, redFrozenAt: flow?.exercise.redFrozenAt }, flow?.slots.find((s) => s.id === slotId))
}

export function useScoringText() {
  const flow = useExerciseFlow()
  return (effect: Parameters<typeof effectScoringText>[0] & { catalogId: string }) => {
    if (flow?.scoring?.model !== "objectives") return effectScoringText(effect)
    const item = flow.catalog.find((c) => c.id === effect.catalogId)
    return effectScoringText({ ...effect, objectiveWeight: isAdhocEffect(effect.catalogId) ? 0 : (item?.weight ?? effect.pointsPenalty) })
  }
}
