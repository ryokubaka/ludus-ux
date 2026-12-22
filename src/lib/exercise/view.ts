import "server-only"

import {
  canApproveEffect,
  canChooseEffect,
  canManageExercise,
  canSeeEffects,
  canSeeGrading,
  decideExerciseVmAccess,
} from "@/lib/exercise/access"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import {
  getExerciseRecord,
  getExerciseMemberCell,
  listExerciseEffects,
  listExerciseRecords,
  listExerciseGrades,
  listExerciseMembers,
  listExerciseMembershipsForUser,
  listExerciseVms,
} from "@/lib/exercise/store"
import type { ExerciseActor, ExerciseCell, ExerciseRecord } from "@/lib/exercise/types"

export function exercisesForActor(actor: ExerciseActor): ExerciseRecord[] {
  if (actor.isAdmin) return listExerciseRecords()
  const ids = new Set(listExerciseMembershipsForUser(actor.username).map((row) => row.exerciseId))
  return listExerciseRecords().filter((exercise) => ids.has(exercise.id))
}

export function exerciseView(actor: ExerciseActor, exerciseId: string) {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) return null
  const cell: ExerciseCell | null = actor.isAdmin ? null : getExerciseMemberCell(exercise.id, actor.username)
  if (!actor.isAdmin && !cell) return null

  const vms = listExerciseVms(exercise.id).filter((vm) =>
    decideExerciseVmAccess({
      isAdmin: actor.isAdmin,
      cell,
      vmCell: vm.cell,
      action: "list",
    }).allowed,
  ).map((vm) => ({
    ...vm,
    viewOnly: decideExerciseVmAccess({
      isAdmin: actor.isAdmin,
      cell,
      vmCell: vm.cell,
      action: "console",
    }).viewOnly,
    canPower: decideExerciseVmAccess({
      isAdmin: actor.isAdmin,
      cell,
      vmCell: vm.cell,
      action: "power",
    }).allowed,
  }))

  return {
    exercise,
    cell: actor.isAdmin ? "admin" : cell,
    canManage: canManageExercise(actor.isAdmin),
    canChooseEffect: canChooseEffect(actor.isAdmin, cell),
    canApproveEffect: canApproveEffect(actor.isAdmin, cell),
    canSeeEffects: canSeeEffects(actor.isAdmin, cell),
    canSeeGrading: canSeeGrading(actor.isAdmin, cell),
    members: actor.isAdmin ? listExerciseMembers(exercise.id) : [],
    vms,
    catalog: canChooseEffect(actor.isAdmin, cell) || canApproveEffect(actor.isAdmin, cell) ? EXERCISE_EFFECT_CATALOG : [],
    effectTargets: canChooseEffect(actor.isAdmin, cell)
      ? listExerciseVms(exercise.id).filter((vm) => vm.cell === "blue").map((vm) => ({ proxmoxId: vm.proxmoxId, name: vm.name }))
      : [],
    effects: canSeeEffects(actor.isAdmin, cell) ? listExerciseEffects(exercise.id) : [],
    grades: canSeeGrading(actor.isAdmin, cell) ? listExerciseGrades(exercise.id) : [],
  }
}
