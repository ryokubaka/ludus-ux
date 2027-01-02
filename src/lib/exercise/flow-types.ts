import type { ExerciseCatalogItem, ExerciseEffect, ExerciseRedOpsMode } from "@/lib/exercise/types"

export const EFFECT_EVENT_KINDS = ["scheduled", "unscheduled", "schedule_failed", "retried", "withdrawn", "voided", "prevented"] as const
export type EffectEventKind = (typeof EFFECT_EVENT_KINDS)[number]

export const EFFECT_EVENT_LABEL: Record<EffectEventKind, string> = {
  scheduled: "Scheduled",
  unscheduled: "Schedule removed",
  schedule_failed: "Scheduled run failed",
  retried: "Reopened after failure",
  withdrawn: "Withdrawn",
  voided: "Voided",
  prevented: "Marked prevented",
}

export interface EffectEvent {
  id: number
  effectId: string
  kind: EffectEventKind
  actor: string
  note: string | null
  at: number
}

export interface BulkOutcome {
  id: string
  ok: boolean
  error?: string
}

/** Whether Caldera carries out this scenario effect unless red chooses to do it by hand. */
export function catalogItemUsesCaldera(item: Pick<ExerciseCatalogItem, "calderaAbilityId" | "calderaAdversaryId" | "delivery">, mode: ExerciseRedOpsMode): boolean {
  return mode === "caldera" && item.delivery !== "manual" && !!(item.calderaAbilityId || item.calderaAdversaryId)
}

export const effectCanWithdraw = (fx: Pick<ExerciseEffect, "status">) => fx.status === "pending" || fx.status === "approved"
export const effectCanRetry = (fx: Pick<ExerciseEffect, "status">) => fx.status === "failed"
export const effectCanVoid = (fx: Pick<ExerciseEffect, "status">) => fx.status === "sent"
