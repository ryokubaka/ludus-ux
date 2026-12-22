import type { ExerciseCell, ExerciseEffectStatus, ExerciseVmCell } from "@/lib/exercise/types"

export type ExerciseVmAction = "list" | "console" | "power" | "mutate"

export type ExerciseVmDecision = {
  allowed: boolean
  viewOnly: boolean
}

const DENY: ExerciseVmDecision = { allowed: false, viewOnly: false }

export function canManageExercise(isAdmin: boolean): boolean {
  return isAdmin
}

export function canSeeExercise(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell !== null
}

export function canSeeWhiteViews(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white"
}

export function canSeeGrading(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white"
}

export function canRecordGrade(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white"
}

export function canSeeEffects(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "red" || cell === "white"
}

export function canChooseEffect(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "red"
}

export function canApproveEffect(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white"
}

/** An effect may run only after it has been approved. Pending and rejected never send. */
export function canSendEffect(status: ExerciseEffectStatus): boolean {
  return status === "approved"
}

export function canUseRangeTools(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  if (isAdmin) return true
  if (cell === null) return true
  return false
}

export function decideExerciseVmAccess(input: {
  isAdmin: boolean
  cell: ExerciseCell | null
  vmCell: ExerciseVmCell | null
  action: ExerciseVmAction
}): ExerciseVmDecision {
  if (input.isAdmin) return { allowed: true, viewOnly: false }
  if (input.cell === null) return DENY
  if (input.vmCell === null) return DENY

  switch (input.cell) {
    case "blue":
      if (input.vmCell !== "blue") return DENY
      return { allowed: true, viewOnly: false }
    case "red":
      if (input.vmCell !== "red") return DENY
      return { allowed: true, viewOnly: false }
    case "white":
      if (input.vmCell !== "blue") return DENY
      switch (input.action) {
        case "list":
        case "console":
          return { allowed: true, viewOnly: true }
        case "power":
        case "mutate":
          return DENY
        default: {
          const exhaustive: never = input.action
          return exhaustive
        }
      }
    default: {
      const exhaustive: never = input.cell
      return exhaustive
    }
  }
}

export function canAccessExerciseRange(input: {
  isAdmin: boolean
  cell: ExerciseCell | null
  rangeIsExercise: boolean
}): boolean {
  if (!input.rangeIsExercise) return true
  return canSeeExercise(input.isAdmin, input.cell)
}

export function canMutateExerciseRange(input: {
  isAdmin: boolean
  cell: ExerciseCell | null
  rangeIsExercise: boolean
}): boolean {
  if (!input.rangeIsExercise) return true
  if (input.isAdmin) return true
  return false
}
