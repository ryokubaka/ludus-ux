import {
  normalizeExerciseUsername,
  type ExerciseAccessPolicy,
  type ExerciseCell,
  type ExerciseEffectStatus,
  type ExerciseInject,
  type ExerciseMember,
  type ExerciseStatus,
  type ExerciseVmCell,
} from "@/lib/exercise/types"

export type ExerciseVmAction = "list" | "console" | "power" | "mutate"

export type ExerciseVmDecision = {
  allowed: boolean
  viewOnly: boolean
}

const DENY: ExerciseVmDecision = { allowed: false, viewOnly: false }

/** Global LUX admins can create/delete exercises, manage slots, and configure gateways. */
export function canManageExercise(isAdmin: boolean): boolean {
  return isAdmin
}

/** Admins and Exercise Control can manage cell members, scenarios, and gateway proposals. */
export function canControlExercise(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "control"
}

export function canSeeExercise(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell !== null
}

export function canSeeWhiteViews(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white" || cell === "control"
}

export function canSeeGrading(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white" || cell === "control"
}

export function canRecordGrade(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white" || cell === "control"
}

export function canManageClockAndInjects(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white" || cell === "control"
}

/** Call after checking visibility, including slot and audience. */
export function canRescindInjectAck(
  isAdmin: boolean,
  cell: ExerciseCell | null,
  username: string,
  inject: Pick<ExerciseInject, "acknowledgedBy">,
): boolean {
  return canManageClockAndInjects(isAdmin, cell) ||
    (Boolean(inject.acknowledgedBy) && normalizeExerciseUsername(inject.acknowledgedBy) === normalizeExerciseUsername(username))
}

/**
 * Whether an actor may acknowledge one visible inject. Only the cell it was sent to
 * responds; blue answers exercise-wide notifications so Grading credits the right team.
 */
export function canAcknowledgeInject(
  isAdmin: boolean,
  cell: ExerciseCell | null,
  inject: Pick<ExerciseInject, "audience">,
): boolean {
  if (isAdmin || cell === null) return false
  return inject.audience === cell || (inject.audience === "all" && cell === "blue")
}

/** Whether an actor can see one inject. White, control, and admins see every inject. */
export function canSeeInject(
  isAdmin: boolean,
  cell: ExerciseCell | null,
  memberSlotId: string | null,
  inject: Pick<ExerciseInject, "status" | "slotId" | "audience">,
): boolean {
  if (canManageClockAndInjects(isAdmin, cell)) {
    return !inject.slotId || memberCanActOnSlot(isAdmin, cell ? { cell, slotId: memberSlotId } : null, inject.slotId)
  }
  if (cell === null) return false
  if (inject.status !== "delivered") return false
  const spansAllSlots = cell !== "blue" && !memberSlotId
  if (inject.slotId && !spansAllSlots && inject.slotId !== memberSlotId) return false
  return inject.audience === "all" || inject.audience === cell
}

/**
 * Whether an actor may see or act on records of one slot. Admins and non-blue
 * members without a slot span every slot; a slot-scoped member only their own.
 */
export function memberCanActOnSlot(
  isAdmin: boolean,
  member: Pick<ExerciseMember, "cell" | "slotId"> | null,
  slotId: string | null,
): boolean {
  if (isAdmin) return true
  if (!member) return false
  if (!member.slotId) return member.cell !== "blue"
  return slotId === member.slotId
}

/** Exercise-wide actions (clock, settings, scenarios, gateway review) need an admin or an unscoped member. */
export function canActExerciseWide(
  isAdmin: boolean,
  member: Pick<ExerciseMember, "slotId"> | null,
): boolean {
  return isAdmin || (member !== null && !member.slotId)
}

export function canSeeEffects(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "red" || cell === "white" || cell === "control"
}

export function canChooseEffect(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "red"
}

export function canApproveEffect(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white" || cell === "control"
}

/**
 * Executing/sending an already-approved effect is separated from approval:
 * White Cell approves/rejects/kills only and never sends. Red Cell and LUX Admins send.
 */
export function canSendApprovedEffect(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "red"
}

export function canKillCaldera(isAdmin: boolean, cell: ExerciseCell | null): boolean {
  return isAdmin || cell === "white" || cell === "control"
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

/**
 * Determine whether an actor can see or operate on a specific VM inside an exercise slot.
 *
 * Slot scoping rule:
 * - Blue cell members are strictly scoped to their assigned `memberSlotId` so
 *   Blue Team 1 can NEVER see or touch Blue Team 2's VMs.
 * - Red, White, and Control span all slots when `memberSlotId` is null, or are
 *   scoped to one slot if `memberSlotId` is set.
 * - White and Control can ONLY list/console blue VMs with `viewOnly: true`.
 */
/** Whether Blue Team VM/console access is suspended because the exercise is paused (PAUSEX). */
export function isBlueAccessPaused(
  isAdmin: boolean,
  cell: ExerciseCell | null,
  exerciseStatus?: ExerciseStatus | null,
): boolean {
  return !isAdmin && cell === "blue" && exerciseStatus === "paused"
}

/** A held team is treated as if the exercise were paused for it. */
export function teamAccessStatus(
  status: ExerciseStatus | null | undefined,
  slot: { heldAt?: number | null } | null | undefined,
): ExerciseStatus | null {
  return slot?.heldAt ? "paused" : (status ?? null)
}

/** Whether the exercise keeps blue off its VMs before the start and after the end. */
export function isBlueAccessClosed(
  isAdmin: boolean,
  cell: ExerciseCell | null,
  exerciseStatus?: ExerciseStatus | null,
  accessPolicy?: ExerciseAccessPolicy | null,
): boolean {
  return !isAdmin && cell === "blue" && accessPolicy === "running_only" && (exerciseStatus === "draft" || exerciseStatus === "ended")
}

export function decideExerciseVmAccess(input: {
  isAdmin: boolean
  cell: ExerciseCell | null
  vmCell: ExerciseVmCell | null
  action: ExerciseVmAction
  memberSlotId?: string | null
  vmSlotId?: string | null
  exerciseStatus?: ExerciseStatus | null
  accessPolicy?: ExerciseAccessPolicy | null
}): ExerciseVmDecision {
  if (input.isAdmin) return { allowed: true, viewOnly: false }
  if (input.cell === null) return DENY
  if (input.vmCell === null) return DENY
  if (isBlueAccessPaused(input.isAdmin, input.cell, input.exerciseStatus)) return DENY
  if (isBlueAccessClosed(input.isAdmin, input.cell, input.exerciseStatus, input.accessPolicy)) return DENY

  // Enforce slot isolation when both slot IDs are present, and always require slot match for blue.
  if (input.cell === "blue") {
    if (input.memberSlotId && input.vmSlotId && input.memberSlotId !== input.vmSlotId) {
      return DENY
    }
    if (!input.memberSlotId && input.vmSlotId) {
      // Unassigned blue user cannot access arbitrary team slots
      return DENY
    }
  } else if (input.memberSlotId && input.vmSlotId && input.memberSlotId !== input.vmSlotId) {
    return DENY
  }

  switch (input.cell) {
    case "blue":
      if (input.vmCell !== "blue") return DENY
      return { allowed: true, viewOnly: false }
    case "red":
      if (input.vmCell !== "red") return DENY
      return { allowed: true, viewOnly: false }
    case "white":
    case "control":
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
  memberSlotId?: string | null
  rangeSlotId?: string | null
  exerciseStatus?: ExerciseStatus | null
  accessPolicy?: ExerciseAccessPolicy | null
}): boolean {
  if (!input.rangeIsExercise) return true
  if (input.isAdmin) return true
  if (input.cell === null) return false
  if (isBlueAccessPaused(input.isAdmin, input.cell, input.exerciseStatus)) return false
  if (isBlueAccessClosed(input.isAdmin, input.cell, input.exerciseStatus, input.accessPolicy)) return false
  if (input.cell === "blue") {
    if (!input.memberSlotId || !input.rangeSlotId) return false
    return input.memberSlotId === input.rangeSlotId
  }
  if (input.memberSlotId && input.rangeSlotId && input.memberSlotId !== input.rangeSlotId) {
    return false
  }
  return true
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
