import { normalizeExerciseUsername, type ExerciseEffect, type ExerciseEffectStatus } from "@/lib/exercise/types"

type ChangedEffect = Pick<ExerciseEffect, "id" | "status" | "label" | "chosenBy" | "decidedBy">

export interface EffectViewer {
  username: string
  canApprove: boolean
  canSend: boolean
}

export function effectStatuses(effects: readonly ChangedEffect[]): Map<string, ExerciseEffectStatus> {
  return new Map(effects.map((effect) => [effect.id, effect.status]))
}

/**
 * What someone else did since the last view that this person should act on or know about,
 * as one line. Null when there is nothing.
 */
export function effectChangeNotice(
  previous: ReadonlyMap<string, ExerciseEffectStatus>,
  effects: readonly ChangedEffect[],
  viewer: EffectViewer,
): string | null {
  const me = normalizeExerciseUsername(viewer.username)
  const byMe = (name: string | null | undefined) => normalizeExerciseUsername(name ?? "") === me
  const changed = effects.filter((effect) => previous.get(effect.id) !== effect.status)

  const groups = [
    {
      effects: viewer.canApprove ? changed.filter((e) => e.status === "pending" && !byMe(e.chosenBy)) : [],
      one: "Waiting for approval",
      many: "to approve",
    },
    {
      effects: viewer.canSend ? changed.filter((e) => e.status === "approved" && previous.get(e.id) !== "sending" && !byMe(e.decidedBy)) : [],
      one: "Approved, ready to run",
      many: "approved and ready to run",
    },
    {
      effects: changed.filter((e) => e.status === "rejected" && byMe(e.chosenBy) && !byMe(e.decidedBy)),
      one: "Rejected",
      many: "rejected",
    },
  ].filter((group) => group.effects.length > 0)

  if (groups.length === 0) return null
  if (groups.length === 1 && groups[0]!.effects.length === 1) {
    return `${groups[0]!.one}: ${groups[0]!.effects[0]!.label}`
  }
  return groups.map((group) => `${group.effects.length} ${group.many}`).join(", ")
}
