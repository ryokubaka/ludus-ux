import type { CptCell, CptEffectStatus, CptVmCell } from "@/lib/cpt/types"

export type CptVmAction = "list" | "console" | "power" | "mutate"

export type CptVmDecision = {
  allowed: boolean
  viewOnly: boolean
}

const DENY: CptVmDecision = { allowed: false, viewOnly: false }

export function canManageExercise(isAdmin: boolean): boolean {
  return isAdmin
}

export function canSeeExercise(isAdmin: boolean, cell: CptCell | null): boolean {
  return isAdmin || cell !== null
}

export function canSeeWhiteViews(isAdmin: boolean, cell: CptCell | null): boolean {
  return isAdmin || cell === "white"
}

export function canSeeGrading(isAdmin: boolean, cell: CptCell | null): boolean {
  return isAdmin || cell === "white"
}

export function canRecordGrade(isAdmin: boolean, cell: CptCell | null): boolean {
  return isAdmin || cell === "white"
}

export function canSeeEffects(isAdmin: boolean, cell: CptCell | null): boolean {
  return isAdmin || cell === "red" || cell === "white"
}

export function canChooseEffect(isAdmin: boolean, cell: CptCell | null): boolean {
  return isAdmin || cell === "red"
}

export function canApproveEffect(isAdmin: boolean, cell: CptCell | null): boolean {
  return isAdmin || cell === "white"
}

/** An effect may run only after it has been approved. Pending and rejected never send. */
export function canSendEffect(status: CptEffectStatus): boolean {
  return status === "approved"
}

export function canUseRangeTools(isAdmin: boolean, cell: CptCell | null): boolean {
  if (isAdmin) return true
  if (cell === null) return true
  return false
}

export function decideCptVmAccess(input: {
  isAdmin: boolean
  cell: CptCell | null
  vmCell: CptVmCell | null
  action: CptVmAction
}): CptVmDecision {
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
  cell: CptCell | null
  rangeIsExercise: boolean
}): boolean {
  if (!input.rangeIsExercise) return true
  return canSeeExercise(input.isAdmin, input.cell)
}

export function canMutateExerciseRange(input: {
  isAdmin: boolean
  cell: CptCell | null
  rangeIsExercise: boolean
}): boolean {
  if (!input.rangeIsExercise) return true
  if (input.isAdmin) return true
  return false
}
